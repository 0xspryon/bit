/**
 * State for Flow A, now against a real server.
 *
 * One class holding everything the three screens need. It is still deliberately a single
 * object — switching between states quickly is what the scenario picker is for, and a
 * picker that had to coordinate five stores would get in the way of that — but the data
 * behind Connect, the target rail and the New target dialog is no longer static. Every
 * field marked below as server-fed is written only from a response, and the shapes it is
 * written from are the ones declared in `@bit/contracts`.
 *
 * **What is still static, and why.** Every Level 2 section except Goals. A goal is a real
 * row in the open target's own `hunt.sqlite` and the Goals section reads, creates and ends
 * them through the server; the rest of the sidebar is the prototype it was, and a screen
 * that invented a count for them would be a lie the operator cannot see through, so they
 * stay visibly prototypes until there is something real behind each.
 *
 * **The scenario picker still works.** `reset()` loads the mock rows on purpose: a
 * scenario's job is to reach a UI state without reproducing the conditions that cause
 * it. Where a state can now come from the server — a refused password, an unavailable
 * target, a duplicate folder, a failed migration — the real path produces it too, and the
 * scenario is the shortcut rather than the only way in.
 *
 * That includes the Goals page. A scenario has no server to read goals from, so
 * {@link App.previewTarget} declares the prototype's two (`mock.ts`'s `previewGoals`)
 * rather than leaving the page waiting for an answer nothing will send.
 */

import {
  resolvePill,
  thinkingDescriptor,
  type DefinitionAction,
} from "./modelPill";
import {
  droppedModelOptionIds,
  explicitModelOptionSelections,
  MODEL_OPTION_DEFAULT_CHOICE,
  modelOptionDescriptors,
  SCOPE_IMPORT_MAX_LINKS,
  CONNECTION_WITHDRAWN_HEADLINE,
  PERMISSION_SET_HEADLINE,
  SURFACE_MERGED_HEADLINE,
  SURFACE_SPLIT_HEADLINE,
  type RunStopped,
  type AttemptNarration,
  LIVE_SILENCE_LIMIT_SECONDS,
  type GoalOperatorEndStatus,
  goalIsOpen,
  liveFindingCount,
  type GoalSettingsSource,
  type GoalBriefingView,
  type GoalConversationView,
  type GoalSessionView,
  type GoalObservationView,
  type GoalView,
  type GoalPlannerChannelsView,
  type PendingQuestion,
  type QuestionAnswers,
  type ImporterTurnAccepted,
  type AgentSessionView,
  type AgentSessionsView,
  type AgentSessionKind,
  type AgentSessionsTab,
  type AGENT_SESSION_PAGE_SIZES,
  type HarnessInstanceView,
  type ImporterModelView,
  type ImporterSessionView,
  type IntentStatus,
  type IntentRunOrder,
  type IntentView,
  type ModelPill,
  type AgentDefinitionView,
  type GoalGlanceView,
  goalGlance,
  goalNeverStarted,
  WORKER_DEFINITION_ID,
  type LiveRetry,
  type LiveFrame,
  type LiveItem,
  type LiveUsage,
  type ModelOptionDescriptor,
  type ModelOptionSelection,
  type PlanRoundStarted,
  type PlanRoundView,
  type RunningRound,
  type ScopeImportView,
  type ScopeKind,
  type ScopeLabelDraft,
  type ScopeView,
  type TargetView,
  type TargetCounts,
  type TargetSummary,
  SPECIFIC_REASON_REFUSAL,
  isSpecificReason,
} from "@bit/contracts";

import {
  initialTargets,
  previewCounts,
  previewGoals,
  type Target,
} from "./mock";
import {
  activityOrder,
  buildGoalConversation,
  contextMeter,
  goalUsageScope,
  toolNameOfResult,
  usageScope,
  withBlock,
  withoutPartials,
  type ContextMeter,
  type SentTurn,
} from "./chat";
import { server, type ServerClient } from "./client";
import { GoalSettingsState } from "./goalSettings.svelte";
import { AgentFolderState } from "./agentFolder.svelte";
import { BriefFolderState } from "./briefFolder.svelte";
import { FactsState } from "./facts.svelte";
import { EventLogState } from "./eventLog.svelte";
import { FindingsState } from "./findings.svelte";
import { ObservationsState } from "./observations.svelte";
import { NeedsYouState } from "./needsYou.svelte";
import { ConstraintsState } from "./constraints.svelte";
import { SurfaceGraphState } from "./surfaceGraph.svelte";
import { TargetOptionState } from "./targetOption.svelte";
import { TriageState } from "./triage.svelte";
import { YoloState } from "./yolo.svelte";
import { ReportDecisions } from "./reports.svelte";
import {
  DEFAULT_GOAL_TAB,
  pathOf,
  type GoalTab,
  type TargetSettingsPage,
  type CheckSessionKind,
} from "./place";
import type { LoadedFile } from "./attachmentFiles";
import { ComposerFiles, FILES_WITHOUT_WORDS } from "./composerFiles.svelte";
import { importerTurnAccepted, indexedSession } from "./importerChat";
import {
  browserModelMemory,
  usableRemembered,
  type ModelMemory,
} from "./modelMemory";
import { modelDescriptorsIn, modelNameIn } from "./modelNames";
import { switchedNotice } from "./conversationChat";
import { dayText } from "./dates";
import { browserParkedStore, type ParkedStore } from "./conversationParked";
import { noteState, noteToEdit, type NoteState } from "./plannerChannels";
import { PREPARE_YOLO_MESSAGE, answerBriefLine } from "@bit/prompts";
import { ownWorkers, resumeWorkerIndex } from "./goalFormat";
import { startErrorReporting } from "./errorReporting";
import type { ErrorNotice } from "./components/ErrorDialog.svelte";
import {
  ImporterSessions,
  type ImporterScenario,
  type ImporterServer,
} from "./importerSessions.svelte";
import {
  conversationServer,
  isFilesRefusal,
  type ConversationEndpoints,
} from "./conversationServer";
import {
  mockHarnesses,
  mockImporterIndex,
  mockImporterModel,
} from "./mockImporter";

/**
 * A cancellable one-shot timer.
 *
 * A seam rather than a direct `setTimeout`, for the reason {@link App}'s client is one: the
 * live transcript's silence watchdog and reconnect backoff depend on elapsed time;
 * a test of the watchdog that actually waited would be a forty-second test.
 * There is one real implementation and it is three lines; see `test/fakeCountdown.ts` for
 * the other.
 */
/**
 * How often the "Loading the scope" panel asks the server what the import has done.
 *
 * An import writes a dozen rows over a minute or so, and the panel is a receipt rather
 * than a live channel — so this is slow enough to cost nothing and quick enough that a
 * line appears while the operator is still looking at the one before it. The poll
 * reschedules itself after each answer, so this is the gap between answers rather than a
 * rate at which requests are fired.
 */
export const IMPORT_POLL_MS = 900;

export interface Countdown {
  /** Schedules `fire` for `ms` from now. The returned function cancels it. */
  readonly after: (ms: number, fire: () => void) => () => void;
}

/** What the Agent sessions page asks for, as the page holds it (A7 U8b). */
export interface AgentSessionsQueryState {
  readonly tab: AgentSessionsTab;
  readonly needsYou: boolean;
  readonly agent: AgentSessionKind | undefined;
  readonly q: string;
  readonly page: number;
  readonly pageSize: (typeof AGENT_SESSION_PAGE_SIZES)[number];
  /**
   * Hide checks (findings loop F4, A7 E9): triager sessions are left out of the list. On
   * by default — they are short and many — and overridden by an agent filter that names a
   * check kind.
   */
  readonly hideChecks: boolean;
}

export const DEFAULT_AGENT_QUERY: AgentSessionsQueryState = {
  tab: "active",
  needsYou: false,
  hideChecks: true,
  agent: undefined,
  q: "",
  page: 1,
  pageSize: 25,
};

/**
 * How long the frames of a narrating session settle before the Agent sessions list, or the
 * rail's count, is read again (A7 U8b). A turn narrates several frames a second; the second
 * line only has to keep up with a person reading it.
 */
export const AGENT_SESSIONS_REFRESH_MS = 2_500;

/**
 * How long the record frames that move a goal's row settle before the open Goals list is
 * read again (bug-forge C1 fix 2, L1): a round that adds five intents is one read, not five.
 */
export const GOALS_REFRESH_MS = 500;

/**
 * The records after which what was decided for the operator is read again (round yolo1): a
 * decision, or what overrules one, writes one of these.
 */
const DECISION_KINDS = [
  "intent.",
  "plan.question.",
  "plan.round.",
  "constraint.",
  "triage.",
  "report.",
  "run.",
] as const;

/** How long the frames that move what needs the operator settle before it is read again. */
export const NEEDS_YOU_REFRESH_MS = 450;

/**
 * How long the observations read waits behind an `observation.recorded` or `triage.*`
 * record (round obev). Its own delay, not {@link GOALS_REFRESH_MS}: every other list's
 * tests tell their read from the rest by its delay, and an observation's record is the
 * one they send to show that it moves nothing of theirs.
 */
export const OBSERVATIONS_REFRESH_MS = 400;

/**
 * How long the asset reads wait behind an `asset.recorded`, an `asset.imported` or a scope
 * record (round estate, UAT item 1): the rail's counts, and the open Surface graph's tree
 * and assets. A worker mapping a host records a burst of assets; the burst is one read. Its
 * own delay, for {@link OBSERVATIONS_REFRESH_MS}'s reason: the lists' tests tell their reads
 * apart by it.
 */
export const ASSETS_REFRESH_MS = 600;

/** How long a failed planner-channels read waits before it is tried again (slice 4b L3). */
export const PLANNER_CHANNELS_RETRY_MS = 5_000;

/**
 * How long the goal chat waits before it asks again after a chat another request is still
 * opening (round chatquestion: the page was reloaded while it opened, or another tab opens
 * it), and how often it asks before it says so and gives the box back.
 */
export const GOAL_CHAT_OPENING_RETRY_MS = 2_000;
export const GOAL_CHAT_OPENING_TRIES = 30;

/** The browser's IANA zone, which the server groups ended sessions into days by. */
const browserTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
};

/** Whether a live frame is a session's narration, which can move the Agent sessions list. */
const sessionFrame = (frame: LiveItem): boolean =>
  frame.importId !== null ||
  frame.goalId !== null ||
  frame.attemptId !== null ||
  frame.roundId !== null;

/**
 * Whether a record moves what the target's assets count as (round estate): an asset was
 * recorded or imported, or the scope that labels them changed. A scope record other than
 * an added entry has no item kind of its own: the server sends it as `record.other`, with
 * the event's kind as its headline.
 */
const assetFrame = (frame: LiveItem): boolean =>
  frame.kind === "asset.recorded" ||
  frame.kind === "asset.imported" ||
  scopeFrame(frame);

/** A merge or a split of the surface tree (round graphids). */
const treeFrame = (frame: LiveItem): boolean =>
  frame.kind === "record.other" &&
  (frame.headline === SURFACE_MERGED_HEADLINE ||
    frame.headline === SURFACE_SPLIT_HEADLINE);

/** The operator took an observation's part in a connection back (round contexts3). */
const withdrawalFrame = (frame: LiveItem): boolean =>
  frame.kind === "record.other" &&
  frame.headline === CONNECTION_WITHDRAWN_HEADLINE;

/** What agents may do with a service was set, on a page or by the goal agent (contexts4). */
const optionFrame = (frame: LiveItem): boolean =>
  frame.kind === "record.other" && frame.headline === PERMISSION_SET_HEADLINE;

/** The operator's scope moved: an entry, or a label set by hand. */
const scopeFrame = (frame: LiveItem): boolean =>
  frame.kind === "scope.entry.added" ||
  (frame.kind === "record.other" && frame.headline.startsWith("scope."));

/** `setTimeout`, as a {@link Countdown}. What the app runs with. */
export const realCountdown: Countdown = {
  after: (ms, fire) => {
    const handle = setTimeout(fire, ms);
    return () => {
      clearTimeout(handle);
    };
  },
};

/**
 * Which top-level screen is showing.
 *
 * `new-target` is new, and it is a screen rather than a flag because A3 turns the New
 * target **dialog** into a **page**: the folder browser becomes the only remaining modal.
 * (It also carried the program links and the "Loading the scope" panel until A6 moved the
 * importer to the Scope page; that is {@link ImporterPhase}'s page, inside a target.)
 */
export type Screen = "connect" | "welcome" | "target" | "new-target";
/**
 * What the Auto-load page is doing.
 *
 * `form` and `importing` are two views of one page, which was A3's C1 and C2 on the
 * create-target page and is now the Scope page's Auto-load sub-page. They are a state on
 * the page rather than two pages because the crumbs, the rail and the page frame do not
 * change between them — only the body does.
 */
export type ImporterPhase = "form" | "importing";
/**
 * What the hunt view knows about the target it is showing.
 *
 * `loading` is a real state rather than "counts are zero": a fresh target genuinely holds
 * zero of everything, so a header cannot use `0` to mean "not read yet" without lying in
 * the one case it is most likely to be looked at.
 */
export type TargetViewState =
  "empty" | "loading" | "ready" | "unavailable" | "unreachable";
export type Theme = "dark" | "light";
/**
 * Why the Connect screen is showing. `expired` is a session that ran out (or went while
 * the app was looking); `revoked` a stored one the server no longer knows — signed out
 * elsewhere, or ended by a password change (round "lan").
 */
export type ConnectError =
  "none" | "password" | "unreachable" | "expired" | "revoked";
/**
 * What the create-target form is showing, which is mostly which refusal.
 *
 * Every refusal is its own state, and the states differ by what the operator must change.
 * `denied` is "this folder cannot be read": a permission, or a path the server will not
 * take, where granting access and choosing it again is a real answer. `unusable` is the
 * server saying the folder *can* be read and still cannot host a target, because it holds
 * the directory the target's own data would live in; every planner, goal and import session
 * on such a target would be refused, so retrying cannot help and the screen must not
 * suggest it. `invalid-name` is about the **name**, and it used to land on `denied` — which
 * told an operator who typed `###` three things about their folder, none of which was the
 * problem, and disabled the button that would have let them fix it.
 */
export type CreateState =
  | "idle"
  | "creating"
  | "failed"
  | "duplicate"
  | "denied"
  | "unusable"
  | "invalid-name";
/**
 * What the goals list knows about the target it is showing.
 *
 * `loading` is a state of its own for the reason {@link TargetViewState} gives: a fresh
 * target genuinely has no goals, so an empty list cannot also mean "not read yet" without
 * the empty-state sentence flashing up before the answer arrives.
 */
export type GoalsState = "idle" | "loading" | "ready" | "failed";

/**
 * How a read of the target's scope (or its agent sessions) is going. The same four as
 * {@link GoalsState}, for the same reason: "nothing yet" is a different fact from "not
 * read yet" and from "could not read".
 */
export type AssetsState = "idle" | "loading" | "ready" | "failed";

export interface Scenario {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly apply: (app: App) => void;
}

/**
 * A coarse relative time, from epoch milliseconds.
 *
 * The rail shows this next to each target and the column is narrow, so it is one unit
 * and no suffix — `2m`, `7h`, `6d`. "now" rather than `0s` because a target created a
 * moment ago reading `0s` looks like a missing value.
 */
export const relative = (at: number, now: number): string => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(Math.max(1, minutes))}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)}h`;
  return `${String(Math.round(hours / 24))}d`;
};

/**
 * Turns one server row into a rail row.
 *
 * Every reason the server can give for a target being unavailable maps to the one
 * `missing` state the screens have, because that is the one thing the rail is saying: you
 * cannot open this. *Which* reason it was is kept in `detail`, in the server's own words,
 * and shown where there is room for a sentence. A per-reason badge would be five states
 * for a distinction the operator acts on identically.
 */
export const fromSummary = (summary: TargetSummary, now: number): Target => ({
  id: summary.id,
  name: summary.name,
  path: summary.workspacePath ?? summary.dataDirectory,
  scope: summary.scopeNote === "" ? "—" : summary.scopeNote,
  lastActivity: relative(summary.lastActivityAt, now),
  status: summary.available ? "ready" : "missing",
  detail: summary.detail,
});

/**
 * One options store with one descriptor set, or taken off.
 *
 * The rule behind {@link App.pickImportModelOption}, written as a function because it is
 * a rule rather than plumbing: picking the choice the model
 * marks as its default **removes** the entry instead of storing `"default"` as a value, and
 * an id the model has no descriptor for is refused (`undefined`) rather than stored.
 */
export const withModelOptionPicked = (
  store: Record<string, readonly ModelOptionSelection[]>,
  key: string,
  descriptors: readonly ModelOptionDescriptor[],
  descriptorId: string,
  value: string,
): Record<string, readonly ModelOptionSelection[]> | undefined => {
  const descriptor = descriptors.find((entry) => entry.id === descriptorId);
  if (descriptor === undefined) return undefined;
  const kept = (store[key] ?? []).filter(
    (selection) => selection.id !== descriptorId,
  );
  const isDefault =
    descriptor.options.find((choice) => choice.id === value)?.isDefault ===
    true;
  return {
    ...store,
    [key]: isDefault ? kept : [...kept, { id: descriptorId, value }],
  };
};

/** What a start sends of harness, model and thinking: each part only when chosen. */
export interface RunChoice {
  readonly instanceId?: string;
  readonly model?: string;
  readonly modelOptions?: readonly ModelOptionSelection[];
}

/**
 * The Run dialog's changed pill as a start's choice (bug-forge C2 fix 1, M2).
 *
 * A `null` part is the default and is left out, so the server resolves it. The thinking
 * level is resolved against the pill's **own** instance and model — the one the run goes
 * to — and is sent only when one is set and that model offers it; a level the model's
 * default stands for (`default`) is sent as nothing, as every other pick is.
 */
export const runChoiceOf = (
  pill: ModelPill,
  harnesses: readonly HarnessInstanceView[],
): RunChoice => {
  const resolved = resolvePill(pill, harnesses, "worker");
  const descriptor = thinkingDescriptor(resolved.descriptors);
  const modelOptions =
    descriptor === undefined ||
    pill.thinking === null ||
    pill.thinking === MODEL_OPTION_DEFAULT_CHOICE
      ? undefined
      : explicitModelOptionSelections(resolved.descriptors, [
          { id: descriptor.id, value: pill.thinking },
        ]);
  return {
    ...(pill.harness === null ? {} : { instanceId: pill.harness }),
    ...(pill.model === null ? {} : { model: pill.model }),
    ...(modelOptions === undefined ? {} : { modelOptions }),
  };
};

/*
 * ── What a link that outlived its resource says ──────────────────────────────────
 *
 * Design D5: a bookmark outlives the thing it names, and the app should say so instead of
 * pretending. Three resources can go while a saved link still points at them — a target
 * leaves the registry, a goal id turns out to be another target's, an importer session
 * falls out of the harness's own index — and the rule for all three is the same: fall back
 * to the nearest place that does exist, and say what was missing.
 *
 * The three sentences live together here, out of the methods that raise them, because they
 * are one piece of writing and are easier to keep consistent side by side than three
 * hundred lines apart. They share a shape, and the shape is the point:
 *
 * - **They name the id.** An operator looking at this is deciding whether their bookmark
 *   has a typo in it or the thing really went, and the id is most of that answer.
 * - **They say where the operator has been put**, because being moved without being told
 *   is the failure mode D5 exists to end.
 * - **They blame nobody.** Following your own saved link is not a mistake, and nothing has
 *   gone wrong here that anyone could have avoided: time passed. So no "invalid", no
 *   "error", no "failed" — just what is not there and what is.
 *
 * {@link App.arrivalNote} is where they are put and the shell is what renders them.
 */

/** A path naming a target this server's registry does not hold. */
const targetGoneNote = (targetId: string): string =>
  `This server has no target called "${targetId}", so there was nothing to open. These are the targets it does have.`;

/**
 * A path naming a goal the target it names does not hold.
 *
 * The second sentence is the useful half. A goal id is a handle into one target's evidence
 * — the server's own `GoalNotFound` says so, and answers it for a goal that exists under a
 * *different* target — so "wrong target" is the likeliest reason an operator is reading
 * this, and a sentence that only said "no such goal" would leave them hunting for it.
 */

const goalGoneNote = (goalId: string): string =>
  `This target has no goal under the id "${goalId}". A goal id belongs to one target, so it may be another target's — these are this target's goals.`;

/**
 * A path naming an importer session the importer's index no longer lists.
 *
 * The first sentence is the one that was already in the code before D5, written for the
 * Agent sessions banner; it was right about *what* and wrong only about *where*, so it is
 * kept word for word. The second says where the fallback landed.
 *
 * No id in this one, deliberately: a `ses_…` handle is the harness's and says nothing to an
 * operator that the list beneath it does not say better.
 */
const chatGoneNote = (): string =>
  "That importer session is no longer in the importer's own list, so there is nothing to open it on. The target's agent sessions are listed here.";

/** How long a request to focus a just-started attempt waits for it to be listed. */
export const ATTEMPT_FOCUS_MS = 10_000;

/** How many planner rounds the Planner tab reads at a time (goal port G2, G1 review L4). */
export const PLAN_ROUNDS_PAGE = 50;

/** Whether a start was refused by the target's "Run at most (whole target)". */
const isTargetLimit = (error: object): boolean =>
  "reason" in error && error.reason === "target_at_capacity";

export class App {
  /**
   * The control plane this instance talks to.
   *
   * Not reactive, and deliberately not: it is handed in once and never changes, and a
   * `$state` field here would make "which client did that call go to" a question about
   * when an effect ran. It holds the session token too — see {@link ServerClient} — so
   * everything that reaches the network, including signing out, goes through this one
   * reference and a test needs no second seam to intercept it.
   */
  readonly client: ServerClient;

  /**
   * How this instance schedules the one thing it does on a timer.
   *
   * Not reactive and never reassigned, for the same reason {@link client} is not: it is
   * handed in once, and a `$state` field would make "which timer did that watchdog use" a
   * question about when an effect ran.
   */
  readonly countdown: Countdown;

  /**
   * Defaults to the live client and real timers, so `new App()` is unchanged for the route
   * that mounts it. Both parameters exist for the tests, which hand in hand-written
   * doubles; neither is a configuration point and there is no second real implementation
   * of either.
   */
  constructor(
    client: ServerClient = server,
    countdown: Countdown = realCountdown,
    modelMemory: ModelMemory = browserModelMemory,
    parkedStore: ParkedStore = browserParkedStore,
  ) {
    this.client = client;
    this.countdown = countdown;
    this.modelMemory = modelMemory;
    this.parkedStore = parkedStore;
  }

  /**
   * Where the harness and model last picked for a new importer session are kept, per target
   * (`modelMemory.ts`). Handed in once, like {@link countdown}; the tests hand in
   * their own so one test's pick is not the next one's default.
   */
  readonly modelMemory: ModelMemory;

  /**
   * Where the importer keeps the words of messages that did not land, per target, in this
   * tab (`conversationParked.ts`). Handed in once, like {@link modelMemory}.
   */
  readonly parkedStore: ParkedStore;

  screen = $state<Screen>("connect");
  theme = $state<Theme>("dark");

  /* Connect */
  /**
   * Where the server is.
   *
   * The page's own origin, because the browser reaches the control plane same-origin —
   * through the dev server's `/api` proxy in development, from the server itself in a
   * packaged deployment. It stays an editable field because an operator may genuinely be
   * pointing at another machine, and a wrong answer here is exactly what the
   * server-unreachable state is for.
   */
  serverUrl = $state(
    typeof location === "undefined" ? "http://127.0.0.1:3000" : location.origin,
  );
  password = $state("");
  connectError = $state<ConnectError>("none");
  connecting = $state(false);
  /** Forces the next connect attempt to fail as if the server were down. */
  simulateDown = $state(false);
  /** Whatever the transport said, for the console rather than the screen. */
  connectDetail = $state("");

  /* Welcome */
  /** Server-fed. Empty until a session is open; `reset()` loads the mock rows. */
  targets = $state<Target[]>([]);
  selectedId = $state("");
  search = $state("");
  reconnecting = $state(false);
  bannerDismissed = $state(false);

  /** Whether the password field is showing its value. */
  passwordVisible = $state(false);

  /* Level 2 — inside an open target */
  navItem = $state("goals");
  /**
   * Which target {@link counts} were read for.
   *
   * Carried next to the counts rather than assumed to be `selectedId`, because they are
   * written at different times: the id changes the moment a target is opened and the
   * counts arrive one round trip later. The header renders counts only when these agree,
   * which is what makes "no data from one target appears while viewing the other" a
   * property of the screen rather than a property of how fast the server answered.
   */
  viewTargetId = $state("");
  /** Server-fed: what the open target's own database holds. */
  counts = $state<TargetCounts | undefined>(undefined);
  viewState = $state<TargetViewState>("empty");
  /** The server's own words for a refusal, shown instead of the counts. */
  viewDetail = $state("");
  /**
   * The target named by a URL that could not be opened yet.
   *
   * A deep link arrives before there is a session, so the place it names is parked here
   * and acted on once the target list is in hand. Cleared whether or not it resolves — a
   * link to a target that no longer exists should leave the operator on the list, once,
   * rather than re-asking on every refresh of it.
   *
   * This is the only part of the held place `App` reads, because it is the only part `App`
   * can judge: whether this server has such a target. See {@link requestedPath}.
   */
  requestedTargetId = $state("");
  /**
   * The rest of that held place, as the path it arrived as.
   *
   * A path and not a `Place`, because `place.ts` imports `App` — so `App` importing
   * `place.ts` back would be a runtime cycle between the state and its own grammar. The
   * string is opaque here: `App` holds it across the Connect screen and hands it back
   * through {@link replayPath}, and the route, which owns the grammar, is what reads it.
   *
   * Holding the whole place rather than the target alone is what makes a link opened
   * before there is a session land where it pointed. The browser session registry is in
   * memory, so a server restart invalidates it and a bookmark opened the next morning is
   * the common case, not an edge one: `/t/x/assets/scope` has to arrive at Scope after
   * Connect, not merely at the target's Goals page.
   */
  requestedPath = $state("");
  /**
   * The held path, released at the one moment it can be replayed, or `""`.
   *
   * The handshake that keeps the grammar out of `App`. `App` knows *when* a held link can
   * be opened — the list has arrived, by whichever way in — and nothing about *what* the
   * link says; the route knows the grammar and cannot see the moment. So this field is
   * `App` saying "now", and {@link takeReplayPath} is the route taking the answer.
   */
  replayPath = $state("");
  /**
   * What a link that outlived the thing it names has to say, or `""`.
   *
   * The other half of a deep link, and the half design D5 is about: {@link requestedPath}
   * carries a link to the moment it can be followed, and this is what is left when
   * following it finds nothing there. A target the registry has dropped, a goal id that
   * belongs to a different target, an importer session the harness has let go — each used
   * to fail quietly, and each now lands on the nearest place that does exist with its
   * reason here. The three sentences are above the class; this is where they are put.
   *
   * ## Why one field, read by the shell above every screen
   *
   * The three fallbacks land on three different pages — the target list, a target's goal
   * list, its Agent sessions list — so a banner belonging to any one screen would be absent
   * from the other two, which is precisely the bug D5 names: `openImporterSession` had the
   * right sentence on a screen the arrival was not looking at. The route renders this
   * between the crumb bar and the screen, so it is on every page a fallback can reach *by
   * construction* rather than by three separate correct decisions, and a fourth fallback
   * added later inherits the surface instead of needing one.
   *
   * ## Why not {@link toast}
   *
   * That one belongs to the import that read nothing: `role="alert"`, danger-toned,
   * floating over the page. Nothing has failed here — time passed and a link got old — so
   * putting the two on one surface would either dress this up as a failure or quieten that
   * one down to a notice. One surface per severity, and these are two.
   *
   * ## Why it waits
   *
   * This sentence is the answer to a question the operator asked by following a link, and a
   * link can take a while to be answered: a deep link may arrive before there is a session,
   * sit behind Connect for as long as the password takes, and only then turn out to name
   * something gone. A message that timed out would often be gone before the page it belongs
   * to had rendered. So nothing expires it. It goes when the operator dismisses it, and
   * when they navigate — every method below that moves the app clears it, because once they
   * have chosen somewhere else the sentence is about where they were sent, not where they
   * are.
   *
   * ## It is also a history rule
   *
   * The route reads this a second way, as `placeHistory.ts`'s `"fell-back"`: a reflection
   * written while this stands **corrects** the address bar entry the dead link is on
   * instead of adding one. Without that, a bookmark to a deleted target left a `/` entry
   * pushed over `/t/<gone>`, and Back onto `/t/<gone>` bounced and pushed another — a Back
   * button that could not leave the page. So the note is what makes a failed arrival cost
   * no history entry.
   */
  arrivalNote = $state("");
  /**
   * Whether the target's rail is put away.
   *
   * Hidden, not collapsed to icons: the crumb bar takes over the one job the rail did that
   * nothing else does — moving between sections — by growing a section crumb while the
   * rail is gone. So there is never a state with two ways to switch section on screen.
   */
  drawerHidden = $state(false);
  /**
   * Whether the Live dock is open past its one-line summary.
   *
   * Closed by default so the page above it gets the viewport. Kept across targets: it is
   * how this operator likes the screen, not a fact about any one target.
   */
  liveExpanded = $state(false);
  /** Whether the prototype's state picker is open. See `ScenarioBar`. */
  statesOpen = $state(false);

  /* ── Runs ─────────────────────────────────────────────────────────────────── */
  /**
   * The intent the run box is aimed at, or `""` for none.
   *
   * A run claims an intent that already exists, so there is nothing to type: the operator
   * picks "Run this intent" on a row and the box shows that intent's question as the
   * prompt. Held as an id and looked up in {@link intents} rather than as a copy of the
   * row, so the box always shows the intent's *current* status — an intent another tab
   * has since started reads as claimed here too, instead of offering a run the server
   * will refuse.
   */
  runIntentId = $state("");
  /**
   * What became of the last accepted run's harness suggestion, when it could not be honoured.
   *
   * Non-null only when the intent *suggested* an instance and the server ran the default
   * instead; the sentence says so, because a substitution nobody mentions is the quiet
   * kind of lie this product refuses. Cleared by the next start and by leaving the target.
   */
  runFallback = $state<{
    requested: string;
    reason: string;
    ranOn: string;
    /** Whose run it was: the intent's own page (A20) says it of that intent only. */
    intentId: string;
  } | null>(null);
  /** True from submitting until the server has answered, which is not the run's length. */
  starting = $state(false);
  /** The server's own words for a refused start. */
  runDetail = $state("");
  /**
   * Whether the refusal in the Run or the Resume dialog is the target's "Run at most (whole
   * target)": the one refusal that leads to a setting (`TargetLimitLink`).
   */
  atTargetLimit = $state(false);

  /* ── Goals ────────────────────────────────────────────────────────────────── */
  /**
   * The open target's goals, newest first, as the server last told us.
   *
   * Server-fed and one target's at a time: {@link goalsTargetId} says whose, and nothing
   * reads {@link goals} without agreeing with it, for the reason {@link viewTargetId} sits
   * beside {@link counts}. Switching targets clears it before the new answer is asked for,
   * so one target's objectives are never on screen under another's name.
   */
  goals = $state<GoalView[]>([]);
  /** Which target {@link goals} were read for. Empty until the first answer. */
  goalsTargetId = $state("");
  goalsState = $state<GoalsState>("idle");
  /** The server's own words for a failed read. */
  goalsDetail = $state("");
  /** The goal being looked at, or `""` for the list. */
  openGoalId = $state("");
  /** Which tab of the open goal's page is showing (A9): each is its own URL. */
  openGoalTab = $state<GoalTab>(DEFAULT_GOAL_TAB);
  /** Which page of Target settings is showing while `navItem` is `settings` (A10). */
  targetSettingsPage = $state<TargetSettingsPage>("goal-defaults");
  /** On Target settings › Agents, the definition open read-only (A10 T5); "" for the list. */
  openAgentName = $state("");
  /**
   * Target settings › Agents: the agent definitions folder and the set last loaded from it
   * (goal port slice F), as the server last said.
   */
  readonly agentFolder = new AgentFolderState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut: (reason: "expired") => {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The target's facts (A11, findings loop F2), as the server last said. */
  readonly facts = new FactsState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The target's constraints (surface tree ST3b-2), as the server last said. */
  readonly constraints = new ConstraintsState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** What waits for the operator on the target (round needsyou), as the server last said. */
  readonly needsYou = new NeedsYouState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      get needsYouOpen() {
        return app.needsYouOpen;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /**
   * A pending positive's actions and a check session's read (findings loop F4). A decision
   * may complete an intent or reopen it, so the open goal's intents are read again after one.
   */
  readonly triage = new TriageState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
    () => {
      // The card is on the Observations page too, in the panel and on the record's own page.
      if (this.navItem === "observations") void this.observations.refresh();
      if (this.openGoalId === "") return;
      this.#readIntentRecordsAgain();
      void this.loadIntents(this.openGoalId);
      void this.refreshGoal(this.openGoalId);
    },
  );
  /**
   * The operator's decisions on reports whose review failed (findings loop F6b-1). One may
   * accept a finding or reopen the worker's wait, so the open goal is read again after it.
   */
  readonly reports = new ReportDecisions(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
    () => {
      if (this.openGoalId === "") return;
      void this.loadIntents(this.openGoalId);
      void this.refreshGoal(this.openGoalId);
    },
  );
  /** On Target settings › Briefs, the brief open read-only (A10 B4); "" for the list. */
  openBriefMoment = $state("");
  /** Target settings › Briefs (A10 B1–B8, bug-forge E), as the server last said. */
  readonly briefFolder = new BriefFolderState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut: (reason: "expired") => {
        app.signOut(reason);
      },
    }))(this),
  );
  /** One goal's settings and the target's goal defaults, as the server last said. */
  readonly goalSettings = new GoalSettingsState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut: (reason: "expired") => {
        app.signOut(reason);
      },
      // Plan automatically decides which Open intents have a place in line (round
      // intentorder), and a save of it leaves no record a live frame could say it by.
      goalSaved: (goalId: string) => {
        // It decides too which stopped intents wait for the operator (round needsyou).
        void app.needsYou.load(app.viewTargetId);
        if (app.openGoalId !== goalId) return;
        void app.loadIntents(goalId);
        void app.refreshGoal(goalId);
      },
    }))(this),
  );
  /** Where the New goal dialog's goal copies its settings from: the split button's choice. */
  goalSettingsFrom = $state<GoalSettingsSource>("defaults");
  /** A pin or unpin is with the server for this goal id. */
  /** The goals whose pin or unpin is with the server: per row, so other rows stay usable. */
  goalPinning = $state<readonly string[]>([]);
  /** A pause or resume is with the server for this goal id. */
  goalPausing = $state<readonly string[]>([]);
  /** The last pause or resume refusal, in the server's words. */
  goalPauseDetail = $state("");
  /**
   * The Goals list's line for a row action that failed (Pause, Resume, Pin): which goal, and
   * the server's words. Cleared by the next row action that succeeds.
   */
  goalRowActionDetail = $state("");

  /* ── The Agent sessions list (importer conversation design, S8) ───────────── */

  /**
   * Every long-running agent session on the open target, of every kind, as the server
   * unions them. One target's at a time: {@link agentSessionsTargetId} says whose, and the
   * screen draws nothing that disagrees with {@link viewTargetId}.
   */
  agentSessions = $state<readonly AgentSessionView[]>([]);
  /** Worker sessions the server held back to bound the list; the screen says so. */
  agentSessionsWorkersOmitted = $state(0);
  agentSessionsTargetId = $state("");
  agentSessionsState = $state<AssetsState>("idle");
  agentSessionsDetail = $state("");
  /**
   * The page the rows are, with its groups, counts, range and what the Needs you toggle
   * hides (A7 U8b); `undefined` before the first answer for {@link agentSessionsTargetId}.
   */
  agentSessionsPage = $state<Omit<AgentSessionsView, "sessions"> | undefined>(
    undefined,
  );
  /** What the page asks for: the tab, the filters and the page (A7 E1, E2, E5). */
  agentSessionsQuery = $state<AgentSessionsQueryState>(DEFAULT_AGENT_QUERY);
  /**
   * The open target's counts for the rail (A7 E6): sessions waiting on the operator, and
   * active ones. Read on opening the target, on every read of the list, and again while its
   * sessions narrate; `undefined` until the first answer for this target.
   */
  agentSessionCounts = $state<
    | {
        readonly targetId: string;
        readonly active: number;
        readonly needsYou: number;
      }
    | undefined
  >(undefined);
  /**
   * The Surface graph page (SGP): the target's surface tree for one goal or the whole
   * target, read on arrival and on Refresh, never by a live frame.
   */
  readonly surfaceGraph = new SurfaceGraphState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      get targetName() {
        return (
          app.targets.find((each) => each.id === app.viewTargetId)?.name ??
          app.viewTargetId
        );
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** What agents may do with what they reach through hosts, on the Scope page (contexts4). */
  readonly targetOption = new TargetOptionState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      optionSet: () => app.#refreshScopeQuietly(app.viewTargetId),
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The target's findings (A13, A14, findings loop F6a), as the server last said. */
  readonly findings = new FindingsState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The open goal's YOLO mode (round yolo1): its switch, and what was decided for you. */
  readonly yolo = new YoloState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      get openGoalId() {
        return app.openGoalId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
      placed(goal: GoalView) {
        app.#placeGoal(goal);
        void app.loadRunningRounds();
      },
      stale(goalId: string) {
        void app.refreshGoal(goalId);
      },
    }))(this),
  );
  /**
   * The Observations page (A17, round obev): the target's observations across every goal,
   * read on arrival and re-read by live records.
   */
  readonly observations = new ObservationsState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The Event log (A18, round obev): read on arrival; new events wait behind a pill. */
  readonly eventLog = new EventLogState(
    ((app: App) => ({
      get client() {
        return app.client;
      },
      get serverUrl() {
        return app.serverUrl;
      },
      get viewTargetId() {
        return app.viewTargetId;
      },
      signOut(reason: "expired") {
        app.signOut(reason);
      },
    }))(this),
  );
  /** The pending re-read of the Observations page and the rail's count, or none. */
  #observationsRefresh: (() => void) | undefined;
  /** The pending re-read of the asset counts (the rail's, the open graph's), or none. */
  #assetsRefresh: (() => void) | undefined;
  /** The tree was merged or split since the last of those re-reads. */
  #treeMoved = false;
  /** The pending read of new events behind the Event log, or none. */
  #eventLogRefresh: (() => void) | undefined;
  /** Titles already read, by row key, which a refresh that asks for none keeps. */
  #agentTitles = new Map<string, string>();
  /** The newest read of the list: an older answer that lands after it is dropped. */
  #agentSessionsRead = 0;
  /** A refresh scheduled by live frames, or `undefined` (A7 U8b). */
  #agentSessionsRefresh: (() => void) | undefined;
  /** A Goals list re-read scheduled by live record frames, or `undefined` (C1 fix 2, L1). */
  #goalsRefresh: (() => void) | undefined;
  /** The Needs you re-read waiting for the record to settle (round needsyou). */
  #needsYouRefresh: (() => void) | undefined;
  /** The pending re-read of the target's facts ({@link #refreshFactsFor}), or none. */
  #factsRefresh: (() => void) | undefined;
  /** The pending re-read of the target's constraints, or none. */
  #constraintsRefresh: (() => void) | undefined;
  /** The pending re-read of the target's findings ({@link #refreshFindingsFor}), or none. */
  #findingsRefresh: (() => void) | undefined;
  /**
   * The order the rail's counts were asked for in, by every read that carries them — the
   * page's and the rail's own — and the newest whose answer has been applied. An answer
   * asked for before the one already applied is older news and is dropped (A7 U8b review:
   * a slow rail read overwrote a newer page read's counts).
   */
  #agentCountsAsked = 0;
  #agentCountsApplied = 0;
  /*
   * `agentSessionsNote` was here: "why the last click on a row went nowhere", with the one
   * case being an importer session the importer's index no longer lists.
   *
   * Deleted rather than kept beside {@link arrivalNote}, which now carries that sentence.
   * The case it answered is design D5's, and D5's point is that the answer has to be on the
   * page the link landed on — a banner that only the Agent sessions list rendered was right
   * for the one arrival that came from a click on that list and silent for every arrival
   * that came from a URL. Two surfaces for one event would have left the choice of which to
   * write to whoever added the next fallback.
   */

  /* ── The scope ─────────────────────────────────────────────────────────────── */

  /*
   * The target's assets are not here (round estate): the Surface graph reads them, with
   * each asset's scope state and provenance, and shows them on its rows
   * (`surfaceGraph.svelte.ts`). This page keeps the rules that decide those states.
   */

  /**
   * The open target's authored scope, and the block an agent would be given now.
   *
   * `undefined` until the first answer. `promptBlock` inside it is `null` when nothing is
   * in scope, which is a different thing from not having read it yet.
   */
  scope = $state<ScopeView | undefined>(undefined);
  scopeTargetId = $state("");
  scopeState = $state<AssetsState>("idle");
  scopeDetail = $state("");

  /**
   * The open target's importer sessions as the server indexes them, newest first.
   *
   * What the Auto-load page's session list and the Scope page's "last session" strip both
   * read. **Kept on a failed read** rather than cleared: the strip and the list are
   * conveniences for finding a session again, a stale pointer is still a pointer to the
   * same target, and a transient failure that blanked them would make an operator think the
   * sessions were gone. A change of target clears it (`#clearEstate`), which is the only
   * time it could be someone else's.
   */
  importerIndex = $state<readonly ImporterSessionView[]>([]);
  importerIndexTargetId = $state("");

  /**
   * The newest importer session on the open target, or `undefined` when there is none or
   * the index has not been read for this target yet.
   */
  lastImporterSession = $derived(
    this.importerIndexTargetId === this.viewTargetId
      ? this.importerIndex[0]
      : undefined,
  );

  /* The Add an entry form, on the Scope page */
  entryEffect = $state<"in" | "out">("in");
  entryKind = $state<ScopeKind>("subtree");
  entryValue = $state("");
  /**
   * The server's refusal of the last scope change, or `""`.
   *
   * Kept apart from {@link scopeDetail}, which is a failed *read*: a refusal is an answer
   * about what the operator just asked for and belongs beside the control that caused it,
   * where a read failure belongs at the top of the panel.
   */
  scopeRefusal = $state("");
  /** Whether the refusal above is D2's contradiction, which is the one danger-red case. */
  scopeRefusalContradiction = $state(false);
  /** True while a scope change is in flight, so the control can say so. */
  scopeBusy = $state(false);
  /**
   * The entry the operator has asked to delete and has not yet confirmed, or `""`.
   *
   * Held as an id and not as the entry, so the dialog is drawn from the entries as they
   * are now: if a re-read drops the entry, there is nothing left to confirm and the
   * dialog goes with it rather than offering to delete a row that is already gone.
   */
  scopeEntryToRemove = $state("");
  /**
   * Whether the panel holding the block the agent is given is open on the Scope page.
   *
   * Held here with the tab it belongs to rather than in the screen, so that a test can
   * open it: the markup tests render on the server, where no click can.
   */
  scopeBlockOpen = $state(false);

  /* The New goal dialog */
  goalDialogOpen = $state(false);
  /** The new goal's title: two or three sentences, which is the goal. */
  goalTitle = $state("");
  /** "Ends on a finding" (round goaldef): ticked by default; unticked is a knowledge goal. */
  goalEndsOnFinding = $state(true);
  /** When to end the new goal as a confident positive, and as a confident negative. */
  goalPositiveCriterion = $state("");
  goalNegativeCriterion = $state("");
  goalCreating = $state(false);
  /** A refusal of the create, in the server's words. Shown inside the dialog. */
  goalCreateDetail = $state("");

  /* Ending the open goal */
  /** Whether the end form is showing. Ending is deliberate, so it is never one click. */
  goalEndOpen = $state(false);
  goalEndStatus = $state<GoalOperatorEndStatus>("completed_met");
  goalEndReason = $state("");
  goalEnding = $state(false);
  /** A refusal of the end, in the server's words. Shown beside the control. */
  goalEndDetail = $state("");

  /** The goal being looked at, from the list. Absent if it has left the list. */
  openGoalView = $derived(
    this.goals.find((goal) => goal.goalId === this.openGoalId),
  );

  /* ── The goal briefing ────────────────────────────────────────────────────── */
  /**
   * What a planner round would be given for the open goal, as the server last rendered it.
   *
   * One goal's at a time, like {@link intents}: {@link goalBriefingGoalId} says whose, and
   * nothing reads this without agreeing with {@link openGoalId}. It is the server's
   * rendering and is never assembled here — the panel's whole claim is that it is showing
   * the text the planner gets, and a browser that built any part of it could not make that
   * claim.
   */
  /**
   * The open goal's planner questions and notes (goal-loop slice 4b), as the server last
   * told us: Overview's "Questions from the planner" and "Notes to the planner". Re-read
   * when a question or note record arrives and when a round settles.
   */
  plannerChannels = $state<GoalPlannerChannelsView | undefined>(undefined);
  /** A sentence about the channels' read, or about Answer or Reopen, by question id. */
  plannerChannelsDetail = $state("");
  /**
   * Whether {@link plannerChannels} is the last good read while a newer one failed (slice 4b
   * L3): the section stays, the notes' states are not drawn, and the read is tried again.
   */
  plannerChannelsStale = $state(false);
  #plannerChannelsRetry: (() => void) | undefined;
  plannerQuestionDetail = $state<Readonly<Record<string, string>>>({});
  /** The questions an Answer or Reopen is with the server for. */
  plannerQuestionBusy = $state<readonly string[]>([]);
  /** The question just answered, highlighted until the page is left (H1e). */
  plannerQuestionAnswered = $state("");
  /**
   * A note a link asked Overview to show ("notes: #3" on a round, the chat's note card): its
   * number, which Overview scrolls to and focuses once, then sets back to 0.
   */
  plannerNoteShown = $state(0);
  /**
   * The question the goal agent waits on the operator for, in the goal chat's dock (slice
   * 4b; A7-Q's dock): the replay's answer, moved by live `question` frames since.
   */
  goalQuestion = $state<PendingQuestion | undefined>(undefined);
  goalQuestionBusy = $state(false);
  goalQuestionRefusal = $state<ErrorNotice | undefined>(undefined);

  goalBriefing = $state<GoalBriefingView | undefined>(undefined);
  goalBriefingGoalId = $state("");
  goalBriefingState = $state<GoalsState>("idle");
  /**
   * Why there is no briefing, in the server's words.
   *
   * Carries the over-the-ceiling refusal as well as a failed read, because to the panel
   * they are the same shape of answer: a sentence instead of a briefing. The two numbers
   * are in {@link goalBriefingSize} and {@link goalBriefingCeiling} so the panel can name
   * them without parsing the sentence.
   */
  goalBriefingDetail = $state("");
  /** The rendered size the refusal named, or `undefined` when the failure had no size. */
  goalBriefingSize = $state<number | undefined>(undefined);
  /** The ceiling the refusal named. Also `undefined` for a failure that had none. */
  goalBriefingCeiling = $state<number | undefined>(undefined);

  /* ── Planner rounds ───────────────────────────────────────────────────────── */
  /**
   * The open goal's planner rounds, newest first, as the server last told us.
   *
   * One goal's at a time, like {@link intents} and {@link goalBriefing}:
   * {@link planRoundsGoalId} says whose, and nothing reads this without agreeing with
   * {@link openGoalId}. These are the **rows**, which is where a settled round's
   * disposition lives — the only place it survives a refresh.
   */
  planRounds = $state<PlanRoundView[]>([]);
  /**
   * A round "Plan automatically" could not start since the goal's last round began (goal
   * port B1): bit's sentence naming the instance. Undefined when there is none.
   */
  planLoopRefusal = $state<{ at: number; detail: string } | undefined>(
    undefined,
  );
  planRoundsGoalId = $state("");
  /**
   * How many of the newest rounds the list reads (goal port G2, G1 review L4): a page of
   * {@link PLAN_ROUNDS_PAGE}, raised a page at a time by "Show older rounds", back to one
   * page for another goal. {@link planRoundsTotal} is how many the goal has.
   */
  planRoundsLimit = $state(PLAN_ROUNDS_PAGE);
  /**
   * The round open on the goal's Planner tab (round plannerdrop), in its address as
   * `?round=`. It is held until the operator opens another: a new round never takes over.
   * "" until the tab has opened the newest one, and for another goal.
   */
  openRoundId = $state("");
  planRoundsTotal = $state(0);
  /** The last read of the rounds asked for, and the one the list on screen came from. */
  #planRoundsRead = 0;
  #planRoundsShown = 0;
  planRoundsState = $state<GoalsState>("idle");
  /** The server's own words when the rounds could not be read; kept until a read lands. */
  planRoundsDetail = $state("");

  /**
   * The rounds this server is supervising right now, across every target.
   *
   * **A different question from {@link planRounds} and the difference decides what the
   * control says.** A row saying `running` can be one a dead process left behind, and
   * nothing will settle it until the next startup sweep; a round in this list has a fiber
   * driving it. So "a planner is working on this goal — wait for it" is answered from
   * here, and "the last round concluded X" from the rows.
   */
  runningRounds = $state<RunningRound[]>([]);

  /** True while a `POST .../plan` is in flight, so the button can spin exactly once. */
  planStarting = $state(false);
  /**
   * Why a round was refused, in the server's words, shown beside the control.
   *
   * Every reason `PlanRefused` carries is a sentence written for an operator, and an
   * over-the-ceiling briefing arrives as `GoalBriefingRefused` with its two numbers in
   * {@link planRefusalSize} and {@link planRefusalCeiling} so the control can name them
   * without parsing the sentence.
   */
  planDetail = $state("");
  planRefusalSize = $state<number | undefined>(undefined);
  planRefusalCeiling = $state<number | undefined>(undefined);

  /** The round this process is driving on the open goal, if there is one. */
  openGoalRunningRound = $derived(
    this.runningRounds.find((round) => round.goalId === this.openGoalId),
  );

  /**
   * The open goal's most recent round, by the server's own ordering.
   *
   * `planRounds` is newest first, so this is the head. It is what the goal screen reports:
   * "the round's disposition once recorded" is a statement about the last one.
   */
  latestPlanRound = $derived(
    this.planRoundsGoalId === this.openGoalId ? this.planRounds[0] : undefined,
  );

  /* ── The goal conversation ────────────────────────────────────────────────── */
  /**
   * The open goal's conversation, as the harness last had it.
   *
   * The planner's stages are replayed per stage on the Planner tab; this is the goal
   * agent's, with one state a stage cannot be in: `absent`, for a goal nobody has said anything to. `undefined` means the read has
   * not answered, which the chat shows as `loading` — "we have not asked" and "there is
   * nothing" are different things to tell an operator.
   */
  goalConversation = $state<GoalConversationView | undefined>(undefined);
  goalConversationGoalId = $state("");
  goalConversationState = $state<GoalsState>("idle");
  /** The server's own words when the conversation could not be read at all. */
  goalConversationDetail = $state("");
  /**
   * The activity publish order when the replay answered: live narration at or below it is
   * already in the replay, and above it is this tab's own tail. An in-process counter, so a
   * server restart invalidates the replay and the floor together.
   */
  goalConversationFloor = $state<number | undefined>(undefined);
  /**
   * How many of {@link goalTurns} had been sent when the replay was asked for.
   *
   * **The bound on which of this tab's own messages the replay may cancel.** The replay
   * brings the operator's words back as `user` entries, so a local turn it contains has to
   * be dropped or the sentence appears twice — but it is read on open and re-read only
   * after a send that opens a conversation, so it is usually stale. Cancelling by text
   * alone therefore swallowed a *re-sent* sentence ("ok", "continue") against the old entry
   * and showed it nowhere until a reload. This is a count rather than a clock, for the
   * reason the floor beside it is: a turn numbered above it was sent after the request
   * left, so no answer to that request can contain it. `chat.ts` is where it is applied.
   */
  goalConversationThrough = $state(0);

  /**
   * Which **visit** to a goal conversation this tab is on. Counted, never reset.
   *
   * ## What it is for, and why the count beside it was not enough
   *
   * {@link goalConversationThrough} bounds the cancellation by *how many* turns had been
   * sent, and {@link #clearGoalConversation} renumbers turns from 1 on every navigation. So
   * goal A → B → A, inside one replay round trip, defeats it: the answer to visit one's read
   * arrives while `openGoalId` is A again, passes the `openGoalId === goalId` guard, and
   * installs visit one's `through` — under which visit two's freshly re-sent turn 1 is a
   * cancellation candidate again, and is swallowed if the stale replay happens to contain
   * its text. Slice 9's own finding applies to it exactly: a chat that silently swallows
   * what was just typed is worse than one that shows it twice.
   *
   * A token rather than a larger count, because the thing being identified is the *visit* —
   * a monotonic number taken before a request leaves and compared when it lands. A reply
   * that does not match belongs to a conversation nobody is looking at any more, and it is
   * dropped whole rather than having its parts guarded one at a time.
   *
   * Not a `$state` field anybody renders, and it is deliberately **not** cleared: a reset
   * counter is a counter that can collide with the request it is supposed to tell apart.
   */
  #goalConversationVisit = 0;

  /** What the operator is typing. Cleared the moment the server accepts it. */
  goalMessage = $state("");
  /** True while a message is in flight, so the composer spins exactly once. */
  goalSending = $state(false);
  /** Why a message was refused, in the server's words, beside the composer. */
  goalSendDetail = $state("");
  /**
   * An answered question's notice (slice 6a fix 4, F1: an approval whose delivery bit could
   * not confirm), with the session whose answer it was. Shown under the box only while that
   * session is the one on screen (slice 6b), until that session's next message.
   */
  goalAnswerNotice = $state<
    { readonly session: string | undefined; readonly text: string } | undefined
  >(undefined);
  /**
   * What the server said about the session this tab's last message landed in.
   *
   * Only ever non-empty for a turn that **opened** a conversation, which includes the first
   * message after a restart — and that is the one an operator has to be told about, because
   * a new conversation on a goal that already had one looks from here exactly like the old
   * one continuing.
   */
  goalSessionNote = $state("");
  /**
   * Which harness and model the goal's agent is running on, from the last turn this tab
   * sent.
   *
   * **From a turn, which is why it is `undefined` until this tab has sent one.** The
   * conversation replay says which session the words came from and nothing about what is
   * behind it; `GoalTurnAccepted` is the one answer that names the instance, the provider
   * and the model. So the context panel shows the model once there has been a turn and says
   * nothing before — rather than naming the harness's default, which is a guess about a
   * session somebody else's process may have opened.
   */
  goalAgentRuntime = $state<
    | {
        readonly instanceId: string;
        readonly providerId: string;
        readonly modelId: string;
      }
    | undefined
  >(undefined);
  /**
   * The messages this tab has sent, oldest first.
   *
   * **Local because nothing stores them** (the spec's decision 15 and ruling 4): between
   * typing and a reload, this is the only copy of the operator's half of the conversation.
   * Cleared when the goal changes and on a reload, where the harness's own copy takes over.
   */
  goalTurns = $state<SentTurn[]>([]);

  /**
   * The files the goal composer holds for the next message (A6 U13). They go in that
   * message's own request and the agent is told of them in it; the goal's attach route,
   * which stored files on their own and listed them in every later prompt, is retired.
   */
  readonly goalFiles = new ComposerFiles();

  /* ── Several goal-agent sessions per goal (goal-loop slice 6a, A9 H2b) ───── */
  /**
   * The goal-agent session the operator picked, which the URL carries
   * (`…/chat?session=<id>`). `undefined` while none was picked: the chat then shows the
   * goal's most recently active session, as the server's read defaults to.
   */
  goalSessionId = $state<string | undefined>(undefined);
  /** New session: the chat is empty and the next message opens a fresh session. */
  goalNewSession = $state(false);
  /** The session the server last answered a message or an Answer with: it exists. */
  goalSessionAccepted = $state("");
  /**
   * What the operator staged in the model pill of a session nothing has been said in yet
   * (round uata, UAT item 10): the harness instance, model and options its first message
   * opens it on. The goal's goal-agent default in Settings is not touched by it.
   *
   * `openedSession` is set once that first message was accepted: the pick is then no longer
   * staged — nothing sends it again — and is kept only so the pill names what the session
   * opened on until its own row arrives. Gone with the chat it was staged in
   * ({@link #clearGoalChat}).
   */
  goalSessionPick = $state<
    | {
        readonly goalId: string;
        readonly instanceId: string;
        readonly model: string;
        readonly modelOptions: readonly ModelOptionSelection[];
        readonly openedSession?: string;
      }
    | undefined
  >(undefined);
  /** The goal's sessions for the picker, most recently active first. */
  goalSessions = $state<readonly GoalSessionView[]>([]);
  goalSessionsGoalId = $state("");
  /** Why the session list could not be read, in the server's words. */
  goalSessionsDetail = $state("");
  /** The session whose End is in flight. */
  goalSessionEnding = $state("");
  /** Why an End session was refused. */
  goalSessionEndDetail = $state("");

  /**
   * The session the chat shows: the one picked, else the one the last read was of, else the
   * newest listed — or the goal's own id, which is its first session's (`undefined` in New
   * session, where there is none yet).
   */
  goalChatSession = $derived.by((): string | undefined => {
    if (this.goalNewSession) return undefined;
    if (this.goalSessionId !== undefined) return this.goalSessionId;
    const read =
      this.goalConversationGoalId === this.openGoalId
        ? this.goalConversation?.goalSessionId
        : undefined;
    if (read !== undefined && read !== null) return read;
    const newest =
      this.goalSessionsGoalId === this.openGoalId
        ? this.goalSessions[0]?.goalSessionId
        : undefined;
    if (newest !== undefined) return newest;
    return this.openGoalId === "" ? undefined : this.openGoalId;
  });

  /**
   * The goal chat's model switch (bug-forge C2 fix 1, the composer's pill): the goal-agent
   * session whose switch is with the server, the refusal of one not yet dismissed, and the
   * line said under the box once one is accepted — each kept with its session, so another
   * session on screen shows none of them.
   */
  goalModelSwitching = $state<string | undefined>(undefined);
  goalModelFailure = $state<
    { readonly session: string; readonly notice: ErrorNotice } | undefined
  >(undefined);
  goalModelNotice = $state<
    | {
        readonly session: string;
        readonly text: string;
        /**
         * The same line once the turn that was running when the switch was answered has
         * ended (bug-forge C2 fix 2, L2), as the importer's `onceIdle`: the step it named
         * as running no longer is. Absent when no turn was running.
         */
        readonly onceIdle?: string;
        /**
         * Whether a message has gone to the session since the switch: the notice goes once
         * that message's turn has ended, since the next message it talks about has run.
         */
        readonly sent?: boolean;
      }
    | undefined
  >(undefined);
  /** {@link goalModelNotice}'s text when its session is the one shown, else "". */
  goalModelNoticeShown = $derived(
    this.goalModelNotice !== undefined &&
      this.goalModelNotice.session === this.goalChatSession
      ? this.goalModelNotice.text
      : "",
  );

  /** {@link goalAnswerNotice}'s text when its session is the one shown, else "". */
  goalAnswerNoticeShown = $derived(
    this.goalAnswerNotice !== undefined &&
      this.goalAnswerNotice.session === this.goalChatSession
      ? this.goalAnswerNotice.text
      : "",
  );

  /**
   * A session the URL names that this goal does not list (fix 1): a bogus or another goal's
   * `?session=`. The chat says so and takes no message for it.
   */
  goalSessionMissing = $derived(
    !this.goalNewSession &&
      this.goalSessionId !== undefined &&
      this.goalSessionId !== this.goalSessionAccepted &&
      this.goalSessionsGoalId === this.openGoalId &&
      this.goalSessionsDetail === "" &&
      !this.goalSessions.some(
        (session) => session.goalSessionId === this.goalSessionId,
      ),
  );

  /** The open session's own row, when the list has it. */
  goalChatSessionView = $derived(
    this.goalSessions.find(
      (session) => session.goalSessionId === this.goalChatSession,
    ),
  );

  /**
   * Whether the chat on screen is a session nothing has been said in (round uata, UAT item
   * 10): New session, or a goal that has no goal-agent session at all yet. Its model pill
   * opens, and what is staged there is what the first message opens the session on. Known
   * only once the goal's sessions were listed; false from the moment a message was accepted.
   */
  goalChatFresh = $derived(
    this.goalNewSession ||
      (this.openGoalId !== "" &&
        this.goalSessionsGoalId === this.openGoalId &&
        this.goalSessionsDetail === "" &&
        this.goalSessions.length === 0 &&
        this.goalSessionAccepted === ""),
  );

  /**
   * The planner question a goal nobody has talked to yet waits on (round chatquestion): the
   * oldest open one, while the goal has no goal-agent session at all. The Chat tab's dot
   * asks for it, and a chat that does not exist cannot show it, so the empty chat does.
   * From the last good reads: a later one failing does not take the question off the screen.
   */
  goalChatlessQuestion = $derived.by(() => {
    if (
      this.openGoalId === "" ||
      this.goalSessionsGoalId !== this.openGoalId ||
      this.goalSessions.length > 0 ||
      this.goalSessionAccepted !== ""
    )
      return undefined;
    const goal = this.openGoalView;
    if (goal === undefined || !goalIsOpen(goal.status)) return undefined;
    if (this.plannerChannels?.goalId !== this.openGoalId) return undefined;
    return this.plannerChannels.questions
      .filter((question) => question.state === "open")
      .toSorted((a, b) => a.number - b.number)[0];
  });

  /**
   * The goal's first chat being opened on a planner question, or why it could not be
   * (`refused`, in the server's words); `undefined` when neither. Kept by itself, not read
   * off the question's own busy mark and sentence: those are Reopen's and Dismiss's too, and
   * the session may be listed before the request that opens it has answered.
   */
  goalChatOpening = $state.raw<
    | {
        readonly questionId: string;
        readonly question: string;
        readonly refused: string;
      }
    | undefined
  >(undefined);
  #goalChatOpeningRetry: (() => void) | undefined;
  /** Whether that request is still out: the chat says so, and Send waits for it. */
  goalChatIsOpening = $derived(
    this.goalChatOpening !== undefined && this.goalChatOpening.refused === "",
  );

  /**
   * The question the empty Chat tab opens the goal's first chat on by itself
   * ({@link openChatOnPlannerQuestion}): {@link goalChatlessQuestion}, when the goal's
   * sessions and questions are both read as they stand now, nothing is being opened, and
   * this question's chat was not already refused. A link to a session the goal does not have
   * says so instead.
   */
  goalChatOpensOn = $derived.by(() => {
    const question = this.goalChatlessQuestion;
    if (
      question === undefined ||
      this.goalSessionsDetail !== "" ||
      this.plannerChannelsStale ||
      this.goalSessionMissing ||
      this.goalChatIsOpening ||
      this.goalChatOpening?.questionId === question.questionId
    )
      return undefined;
    return question;
  });

  /** {@link goalSessionPick} while it is still staged for the chat on screen. */
  goalSessionPickStaged = $derived(
    this.goalSessionPick !== undefined &&
      this.goalSessionPick.goalId === this.openGoalId &&
      this.goalSessionPick.openedSession === undefined &&
      this.goalChatFresh
      ? this.goalSessionPick
      : undefined,
  );

  /** Stages the fresh session's harness, model and options: its first message opens on them. */
  stageGoalSessionPick(pick: {
    readonly instanceId: string;
    readonly model: string;
    readonly modelOptions: readonly ModelOptionSelection[];
  }) {
    if (this.openGoalId === "" || !this.goalChatFresh) return;
    this.goalSessionPick = { goalId: this.openGoalId, ...pick };
  }

  /**
   * Whether a live frame is the open chat's: its goal, and its goal-agent session. A frame
   * naming no session is the goal's first session's, whose id is the goal's own.
   */
  isOpenGoalChat(frame: {
    readonly goalId: string | null;
    readonly goalSessionId?: string | null | undefined;
  }): boolean {
    return (
      frame.goalId !== null &&
      frame.goalId === this.openGoalId &&
      (frame.goalSessionId ?? frame.goalId) === this.goalChatSession
    );
  }

  /** True while a round's stop is in flight, so the control spins exactly once. */
  roundStopping = $state("");
  /** Why a stop was refused, in the server's words, beside the control. */
  roundStopDetail = $state("");
  /** Stop butler (ST3c, B): the round whose butler is being stopped, while it is. */
  butlerStopping = $state("");
  /** Why Stop butler was refused, in the server's words, beside its control. */
  butlerStopDetail = $state("");

  /* ── Intents ──────────────────────────────────────────────────────────────── */
  /**
   * The open goal's intents, oldest first, as the server last told us.
   *
   * Server-fed and one goal's at a time: {@link intentsGoalId} says whose, and nothing
   * reads {@link intents} without agreeing with {@link openGoalId}, for the reason
   * {@link goalsTargetId} exists.
   */
  intents = $state<IntentView[]>([]);
  intentsGoalId = $state("");
  /** The order the open goal's waiting intents start in, while one is in force and shows. */
  intentRunOrder = $state<IntentRunOrder | undefined>(undefined);
  intentsState = $state<GoalsState>("idle");
  /**
   * Whether the open goal's intents were read at least once. An intent's own page (A20) then
   * knows a missing one from one on its way, also while the list is read again.
   */
  intentsRead = $state(false);
  /** The server's own words when the intents could not be read. */
  intentsDetail = $state("");

  /* The Add intent form */
  intentFormOpen = $state(false);
  intentQuestion = $state("");
  /** Observation ids chosen as anchors, in the order they were ticked. */
  intentAnchors = $state<string[]>([]);
  /** The wire alias of the dimension the intent addresses, or `""` for none. */
  intentDimension = $state("");
  /**
   * The surface nodes the intent is about (surface tree ST2), as typed: one path a line.
   * The server resolves them and its refusal names the nearest paths, or the target's
   * hosts when none was given, so nothing is checked here.
   */
  intentNodes = $state("");
  intentCreating = $state(false);
  /**
   * The server's sentence when an intent was refused, shown as written.
   *
   * The store's anchoring refusals name what the offending id actually is and what to do
   * instead, so they are the instruction the operator needs and are not paraphrased.
   */
  intentCreateDetail = $state("");
  /** What the form can anchor to: the open goal's observations, read when it opens. */
  goalObservations = $state<GoalObservationView[]>([]);
  goalObservationsState = $state<GoalsState>("idle");

  /**
   * The Intents tab's open dialog (goal-loop slice 5a, H4c, H4f, H4g), or `null`: Reject…
   * (a reason is required), Suggest a worker… (a worker for the end of the chain), Stop
   * worker… (an optional reason) or Resume in another worker… (which chain worker runs it).
   * One at a time; nothing is sent until it is confirmed.
   */
  intentDialog = $state<
    | { readonly kind: "reject"; readonly intentId: string }
    | { readonly kind: "suggest"; readonly intentId: string }
    | {
        readonly kind: "stop";
        readonly intentId: string;
        readonly attemptId: string;
      }
    | {
        readonly kind: "resume";
        readonly intentId: string;
        readonly attemptId: string;
      }
    | null
  >(null);
  /** The dialog's text: a reason (Reject…, Stop worker…) or a why (Suggest a worker…). */
  intentDialogText = $state("");
  /** Suggest a worker…'s pill, and Resume's chosen chain worker (0-based). */
  intentDialogPill = $state<ModelPill>({
    harness: null,
    model: null,
    thinking: null,
  });
  intentDialogWorker = $state(0);
  /**
   * The worker definition Suggest a worker… adds, or Resume in another worker… runs as
   * (slice 5b). For Resume, `""` is the chosen chain worker's own.
   */
  intentDialogDefinition = $state("");
  /**
   * This target's agent definitions, for the dialog's worker definition picker: the goal's
   * settings view's, read again when a dialog opens so a worker made in another tab is there.
   */
  intentDialogDefinitions = $state<readonly AgentDefinitionView[]>([]);
  /** Whether the dialog's request is out, and what it was refused with. */
  intentDialogBusy = $state(false);
  intentDialogDetail = $state("");
  /** Which intent's details are open in the table (H4), or `""`. */
  intentExpanded = $state("");
  /**
   * The intent whose own page is open (A20, round intentpage), or `""`. Kept while one of its
   * attempts' transcripts is read over it. The table keeps what it had unfolded.
   */
  intentPageId = $state("");
  /**
   * How each intent's page was left for something it links to, for the browser's Back: its
   * scroll, what was folded, and the control that had focus, as a selector. Emptied when the
   * table is shown. Read once, by the page that opens.
   */
  readonly intentPagesLeft = new Map<
    string,
    {
      scroll: number;
      folds: Record<string, boolean>;
      whole: boolean;
      focus: string;
    }
  >();
  /** The table's page (0-based) and page size: the tab comes back as it was left. */
  intentListPage = $state(0);
  intentListPageSize = $state(25);
  /** Whether the operator opened the table's Finished group; its rows are what has pages. */
  intentsFinishedOpen = $state(false);
  /** The goal {@link intentListPage} is a page of. */
  #intentListGoal = "";
  /**
   * Overview's At a glance and Recent intent changes for the open goal (goal-loop slice 5b,
   * A9 H1): the server's read on opening, then `goalGlance` over the Intents tab's own list
   * each time that list is read again — the live feed's re-reads included — so the two never
   * disagree. `undefined` until the first answer.
   */
  goalGlanceView = $state<GoalGlanceView | undefined>(undefined);
  /** Each glance source is numbered as it is asked for; an older answer never wins. */
  #glanceAsked = 0;
  #glanceShown = 0;
  /** An intent Overview's Recent intent changes opened on the Intents tab, to show. */
  intentShown = $state<{
    readonly intentId: string;
    /** One observation in its details to scroll to (goal port G2, G1 review N3). */
    readonly observationId?: string | undefined;
    /** One attempt in its details to bring into view (bug-forge 7: Agent sessions' worker row). */
    readonly attemptId?: string | undefined;
    /**
     * Its page, or an attempt's, was just left (A20): its row takes focus where the table was
     * left. A filter that hides it stays.
     */
    readonly left?: true;
    readonly at: number;
  } | null>(null);
  /**
   * An attempt that just started from Resume in another worker… or Start run, for its
   * intent's details to take focus once the attempt is listed (slice 5a fix 1, L5): the
   * control pressed is gone by then, and focus must not fall to the page. A request older
   * than {@link ATTEMPT_FOCUS_MS} is dropped, so a list read much later never steals focus.
   */
  attemptFocus = $state<{
    readonly intentId: string;
    readonly attemptId: string;
    readonly at: number;
  } | null>(null);
  /**
   * An intent whose worker Stop worker… just stopped (fix 2, L-1): once the list shows it
   * no longer claimed, focus goes to its Resume in another worker… or to its row's menu,
   * never the page. Dropped after {@link ATTEMPT_FOCUS_MS} like the request above.
   */
  stopFocus = $state<{ readonly intentId: string; readonly at: number } | null>(
    null,
  );
  /** The table's status filter (H4): every status, or one. */
  intentStatusFilter = $state<IntentStatus | "all">("all");
  /** The table's search text, matched against the question and the anchor. */
  intentSearch = $state("");

  /** The intent the run box is aimed at, with its current status. */
  runIntent = $derived(this.intentById(this.runIntentId));

  /** Whether the Needs you page is the screen (round needsyou). */
  get needsYouOpen(): boolean {
    return this.screen === "target" && this.navItem === "needs-you";
  }

  /**
   * An intent on screen, for the dialogs that act on one: the open goal's, or on the Needs
   * you page the one an item is about, which may be any goal's.
   */
  intentById(intentId: string): IntentView | undefined {
    return this.needsYouOpen
      ? this.needsYou.intent(intentId)
      : this.intents.find((intent) => intent.intentId === intentId);
  }

  /** The status of the goal an {@link intentById} intent is under. */
  goalStatusOf(intent: IntentView): GoalView["status"] | undefined {
    return this.needsYouOpen
      ? this.needsYou.goal(intent.goalId)?.status
      : this.openGoalView?.status;
  }

  /**
   * How many goals the sidebar says the open target has.
   *
   * The list's own length once it has been read for this target, since that is the number
   * of rows the section will show; before that, the count the target header read from the
   * target's file; and `undefined` when neither is this target's, so the sidebar shows no
   * number rather than another target's. Never the intent count it used to borrow.
   */
  goalCount = $derived(
    this.goalsTargetId === this.viewTargetId && this.goalsState === "ready"
      ? this.goals.length
      : this.counts !== undefined && this.viewTargetId === this.selectedId
        ? this.counts.goals
        : undefined,
  );

  /**
   * The open target's counts, only if they are this target's.
   *
   * The same guard {@link goalCount} applies, for the rail's other real numbers: a count
   * read for the target the operator just left must not sit beside the new one's name.
   */
  viewCounts = $derived(
    this.counts !== undefined && this.viewTargetId === this.selectedId
      ? this.counts
      : undefined,
  );

  /** The open target's scope, or `undefined` if it belongs to a target left behind. */
  viewScope = $derived(
    this.scopeTargetId === this.viewTargetId ? this.scope : undefined,
  );

  /**
   * The number a rail item shows, from wherever it really comes from.
   *
   * Goals, Observations, the Surface graph's assets and Scope's "not covered" are read from
   * the open target. Every other item shows
   * **nothing**, because nothing has read a number for it: `undefined` hides the count,
   * and that is what a real item does until it has a figure for *this* target. The rail
   * used to show the prototype's 148 observations beside a header that had read the real
   * figure, and the two disagreed; it then fell back to the prototype's other figures, so
   * a brand-new target with an empty database claimed Findings 2, Evidence 9, Workers 2
   * and Blockers 1 — four numbers nobody had counted, in the same rail as three that had
   * been. A section gets a count here when something reads one.
   */
  navCount(id: string): number | undefined {
    if (id === "needs-you") {
      const waiting = this.needsYou.waiting ?? 0;
      return waiting > 0 ? waiting : undefined;
    }
    if (id === "goals") return this.goalCount;
    if (id === "constraints") {
      // The constraints that wait for the operator (surface tree ST3b-2); with none
      // waiting, no count. The view's own answer once it was read, else the count the
      // target opened with.
      const waiting = this.#constraintsWaiting();
      return waiting > 0 ? waiting : undefined;
    }
    if (id === "findings") {
      // The live findings (round findpage), every one not withdrawn; none, no count. Quiet
      // like Observations': which of them need the operator is the Findings list's to say.
      const live = this.#liveFindings();
      return live > 0 ? live : undefined;
    }
    if (id === "observations") return this.viewCounts?.observations;
    // The assets the hunt has recorded, on the page that lists them (round estate): the
    // figure "Assets N" showed before the Estate tab was folded into the graph.
    if (id === "surface") return this.viewCounts?.assets;
    if (id === "assets") {
      // Scope's badge: the assets no entry and no label covers — the ones that wait for a
      // decision. None waiting, no badge.
      const uncovered = this.viewCounts?.uncoveredAssets ?? 0;
      return uncovered > 0 ? uncovered : undefined;
    }
    if (id === "agent-sessions") {
      // A7 E6: the number waiting on the operator; with nobody waiting, a quiet count of
      // active sessions; with nothing active, none — ended sessions are history.
      const counts = this.agentSessionCounts;
      if (counts === undefined || counts.targetId !== this.viewTargetId) {
        return undefined;
      }
      if (counts.needsYou > 0) return counts.needsYou;
      return counts.active > 0 ? counts.active : undefined;
    }
    return undefined;
  }

  /**
   * Whether a rail item's count is things waiting on the operator, as its name then says:
   * Needs you's, and the sessions and constraints among them. Only Needs you's is drawn in
   * the warning colour (`NavItem.attention`, round needsyou).
   */
  navWaiting(id: string): boolean {
    if (id === "needs-you") return (this.needsYou.waiting ?? 0) > 0;
    if (id === "constraints") return this.#constraintsWaiting() > 0;
    if (id !== "agent-sessions") return false;
    const counts = this.agentSessionCounts;
    return (
      counts !== undefined &&
      counts.targetId === this.viewTargetId &&
      counts.needsYou > 0
    );
  }

  /**
   * Whether a rail item's count is Scope's "not covered" badge (round estate): drawn
   * dashed, as the graph draws that state, and never in a colour — out of scope is not an
   * error.
   */
  navUncovered(id: string): boolean {
    return id === "assets" && (this.viewCounts?.uncoveredAssets ?? 0) > 0;
  }

  /**
   * How many live findings the open target has: the list's answer once it was read — a
   * stored or withdrawn finding re-reads it on any screen ({@link #refreshFindingsFor}) —
   * else the count the target opened with.
   */
  #liveFindings(): number {
    const view =
      this.findings.targetId === this.viewTargetId
        ? this.findings.view
        : undefined;
    return view === undefined
      ? (this.viewCounts?.findings ?? 0)
      : liveFindingCount(view);
  }

  /** How many constraints wait for the operator on the open target. */
  #constraintsWaiting(): number {
    return (
      this.constraints.waitingCount ?? this.viewCounts?.waitingConstraints ?? 0
    );
  }

  /* ── The harness and model picker ─────────────────────────────────────────── */
  /**
   * Every harness instance the server configures, ready or not.
   *
   * Server-fed: the server's configuration, what it observed bringing each harness up, and
   * each harness's answer of the last few seconds for which models it offers. That answer
   * moves while the server runs (fup, item 1), so a picker asks again each time it opens
   * ({@link askHarnesses}; fuq, R1-L1).
   *
   * **The unusable ones are kept.** `ready` is false on them and `reason` says why, and
   * the picker shows them with that sentence instead of dropping them — a configured
   * harness that silently vanished would leave an operator with nothing to act on.
   */
  harnesses = $state<HarnessInstanceView[]>([]);
  /**
   * Whether {@link harnesses} is the server's answer rather than its initial `[]`.
   *
   * An empty list is also what a server with no harness configured says, so emptiness cannot
   * stand for "not read yet". A session's harness is only declared gone once this is true.
   */
  harnessesLoaded = $state(false);

  /* ── Transcripts ──────────────────────────────────────────────────────────── */

  /**
   * The attempt transcript page's conversation (bug-forge C1): the attempt's harness session
   * replayed as chat items, with the goal and intent it ran under.
   */
  transcript = $state<AttemptNarration | undefined>(undefined);
  /**
   * The activity high water taken before {@link transcript} was asked for: live items above
   * it join the replay, those at or below it are already in it (`conversationFeed`).
   */
  transcriptFloor = $state<number | undefined>(undefined);
  /** Which attempt {@link transcript} is about, so a stale read is never shown. */
  transcriptAttemptId = $state("");
  transcriptLoading = $state(false);
  /** Unreachable-server text for the transcript panel. Refusals arrive in the value. */
  transcriptDetail = $state("");

  /* ── The live transcript ──────────────────────────────────────────────────── */
  /**
   * What the open target's live transcript has shown, in arrival order.
   *
   * **Arrival order, and deliberately not re-sorted.** The record items arrive in the
   * order the store assigned them — the server reads `WHERE sequence > ? ORDER BY
   * sequence` and nothing between here and there reorders a stream — so appending is what
   * preserves that order. Sorting by {@link LiveItem.at} would actively break it: two
   * items can share a millisecond, and a run's timestamps come from the store, the harness
   * and this server's own clock, which are three clocks. Sorting by `sequence` would have
   * to invent one for every activity item, which is the claim the contract refuses to make.
   */
  liveItems = $state<LiveItem[]>([]);
  /**
   * The highest store-assigned sequence this tab has been shown.
   *
   * The resume cursor within this tab. A reload has no rendered items, so it reconstructs
   * from zero rather than trusting a persisted cursor whose preceding items are absent.
   */
  liveCursor = $state(0);
  /** Whether the record channel has delivered everything committed up to its cursor. */
  liveCaughtUp = $state(false);
  /**
   * How many committed events the connection would not send, from its opening frame.
   *
   * Non-zero means what is on screen starts part way through this target's record. Shown,
   * not swallowed: a transcript that looked complete and was not is the wrong kind of quiet.
   */
  liveSkipped = $state(0);
  /** True between asking for a connection and whatever ends it. */
  liveWatching = $state(false);
  liveReconnecting = $state(false);
  /** Last persisted recovery outcomes for the target on screen. */
  liveRecoveries = $state<TargetView["recoveries"]>([]);
  /** What ended the connection, in the client's words. Empty while it is up or stopped. */
  liveDetail = $state("");
  /** Which target {@link liveItems} belong to, so one target's never shows under another. */
  liveTargetId = $state("");

  /**
   * The newest model call per session, keyed by {@link usageScope}.
   *
   * **The latest, never a running sum, and that is the whole correctness of the meter.**
   * Both drivers publish cumulative figures that re-count the cached prefix on every call,
   * and `live.ts` has the measured consequence: a meter built by adding these up reads four
   * to five times high. So each frame *replaces* the one before it for its session —
   * including a frame with the same `callId`, which is how Claude Code tops up a call's
   * output count once its turn ends — and nothing here accumulates anything.
   *
   * A record rather than a `Map` because `$state` has to see the write: reassigning the
   * object is what makes the deriveds below recompute.
   *
   * Cleared with {@link liveItems} when the target changes, for that field's reason: a
   * figure from another target's run has no place on this one's screen.
   */
  liveUsage = $state<Record<string, LiveUsage>>({});

  /**
   * A provider's refusal each session's harness is retrying, keyed by {@link usageScope}: the
   * last {@link LiveRetry} for it. A chat shows `retryNote` of its own session's as a
   * passing status line. Gone at the session's next words, call or tool, at its turn's end,
   * and when the server lets the session go — a retry that worked leaves nothing to say, and
   * one that did not ends the turn with the provider's error, which is an item.
   */
  liveRetry = $state<Record<string, LiveRetry>>({});

  /**
   * The open goal's **conversation**: the agent's narration, the record of what it did, and
   * what this tab has said to it.
   *
   * One stretch with a composer; the rules are in `chat.ts`.
   */
  /**
   * Whether the agent still owes an answer to the last thing this tab said.
   *
   * True while a message is in flight, and after it is accepted until **any** narration for
   * this goal arrives above the publish order the message was sent at. That is the same
   * join everything else on this surface uses, and it is deliberately not a timeout: an
   * agent reading a briefing can be quiet for a while, and a strip that gave up on it
   * would be inventing a deadline for work this build does not bound.
   */
  goalAwaiting = $derived.by(() => {
    if (this.goalSending) return true;
    const last = this.goalTurns.at(-1);
    if (last === undefined) return false;
    return !this.liveItems.some(
      (item) =>
        this.isOpenGoalChat(item) && (activityOrder(item) ?? -1) > last.after,
    );
  });

  goalConversationChat = $derived(
    buildGoalConversation({
      goalId: this.openGoalId,
      goalSessionId: this.goalChatSession,
      items: this.liveTargetId === this.viewTargetId ? this.liveItems : [],
      conversation:
        this.goalConversationGoalId === this.openGoalId
          ? this.goalConversation
          : undefined,
      narrationFloor: this.goalConversationFloor,
      sent: this.goalTurns,
      replayedThrough: this.goalConversationThrough,
      awaiting: this.goalAwaiting,
      /*
       * Whether a write with no record yet is still worth waiting for, which is the goal's
       * own status and not anything the conversation knows. `true` while the row has not
       * loaded: see `chat.ts` on why an unknown reads as `pending` rather than `unresolved`.
       */
      conversationLive: goalIsOpen(this.openGoalView?.status ?? "running"),
    }),
  );

  /** The context meter for the goal conversation: its own agent's session. */
  goalContextMeter: ContextMeter | undefined = $derived.by(() =>
    this.openGoalId === ""
      ? undefined
      : contextMeter(
          this.liveUsage[
            goalUsageScope(this.goalChatSession ?? this.openGoalId)
          ],
        ),
  );

  /**
   * Ids already shown, so an item delivered twice is shown once.
   *
   * A reconnect re-reads a range of the record on purpose — the client's cursor is the last
   * item it *received*, and asking to be answered after it is what guarantees nothing
   * committed in the gap is skipped — so the same event arriving again is the normal case
   * rather than a fault, and this is what makes it invisible. A record item's id is the
   * store's own event id, which is why that works across connections and across a server
   * restart.
   *
   * **Bounded at {@link App.LIVE_IDS_KEPT}, oldest evicted first.** Unbounded, this grew
   * one string per narrated moment for as long as a tab stayed open on a run, which for an
   * agent working overnight is the one structure here with no ceiling at all.
   *
   * What the bound costs, stated rather than hoped over: an id evicted after
   * `LIVE_IDS_KEPT` newer items would be shown a second time if the server sent it again.
   * Within one connection the server never does — the record reader's cursor only moves
   * forward — so the only path is a reconnect, which resumes *after* the cursor and
   * therefore re-sends only what is newer than the last item this tab saw. The eviction
   * window is four times the number of items kept on screen, so the ids that can be
   * re-delivered are, by a wide margin, ones already dropped from the view.
   *
   * Not `$state`: nothing renders it, and a reactive `Set` would make every arrival
   * invalidate every reader of the list.
   */
  #shown = new Set<string>();
  /**
   * The same ids in arrival order, so the oldest can be evicted.
   *
   * A second structure rather than relying on `Set` iteration order: insertion order is
   * specified for `Set`, but evicting from the front of it means `values().next()` per
   * eviction, and an array index is the same answer without the iterator.
   */
  #shownOrder: string[] = [];
  /** The live connection's stop function, while one is open. */
  #stopLive: (() => void) | undefined;
  /**
   * Cancels the silence watchdog, while one is armed.
   *
   * See {@link App.prototype.watchLive}. Held apart from {@link stopLive} because the two
   * are cancelled on different occasions: every frame re-arms the watchdog without touching
   * the connection.
   */
  #cancelSilence: (() => void) | undefined;
  #cancelReconnect: (() => void) | undefined;
  #liveGeneration = 0;
  #reconnectFailures = 0;

  /* New target */
  dialogOpen = $state(false);
  /** Server-fed: the folder currently being listed. */
  dialogPath = $state("");
  /** Server-fed: the configured root. Nothing above it is reachable. */
  dialogRoot = $state("");
  /**
   * Server-fed: where this server keeps `control.sqlite` and every target's directory.
   *
   * Held for one sentence on the create-target form, and that sentence is the one the
   * field used to get wrong: the chosen folder is the workspace, and the hunt database is
   * written under *this* root instead. It is the server's answer rather than a guess —
   * `HUNT_ROOT` is the server's environment and the browser cannot see it — and `""` until
   * the answer arrives, which the form words around rather than filling with a placeholder.
   */
  huntRoot = $state("");
  /** Server-fed: the parent, or `null` at the root. */
  dialogParent = $state<string | null>(null);
  /** Server-fed: the immediate subdirectories of `dialogPath`. */
  dialogEntries = $state<{ name: string; path: string }[]>([]);
  /** A refusal from the picker, in the server's words. */
  dialogPathError = $state("");
  dialogBusy = $state(false);
  dialogChosen = $state("");
  /**
   * The row the folder picker has selected, which is **not** yet the form's folder.
   *
   * It used to be the same field, and that is what made the picker's only exit a dead
   * end: a stale selection outlived the listing it was made in, so typing a new path and
   * submitting it left `dialogChosen` on the old folder, "Use this folder" handed back
   * that old folder — the one the refusal was about — and nothing reset the refusal. Two
   * paths were on screen, the selected one and the one being listed, and the button took
   * the one the operator had moved away from.
   *
   * Held apart, the picker is free to drop a selection the moment the listing moves (see
   * {@link App.prototype.browseTo}) without Cancel losing the folder the form already
   * had. Only {@link App.prototype.useChosenFolder} promotes it.
   */
  dialogSelection = $state("");
  #dialogName = $state("");
  /**
   * The target's name, as typed.
   *
   * An accessor rather than a plain field so that editing it clears the server's refusal
   * *of this string*. Without that, an operator who typed `###`, was told the name could
   * not be used and then corrected it was left reading a refusal about a name that was no
   * longer on screen.
   */
  get dialogName(): string {
    return this.#dialogName;
  }
  set dialogName(name: string) {
    if (name === this.#dialogName) return;
    this.#dialogName = name;
    if (this.createState === "invalid-name") {
      this.createState = "idle";
      this.createDetail = "";
    }
  }
  dialogScope = $state("");
  createState = $state<CreateState>("idle");
  /** The server's own words for whichever create state is showing. */
  createDetail = $state("");
  /** For the duplicate state: the target already holding that folder. */
  duplicateOf = $state("");

  /**
   * Whether the folder browser is open.
   *
   * **The only modal A3 leaves standing.** It does one thing and hands back one value, so
   * it can be modal without trapping anything: open it, choose, land back on the form with
   * the path filled and every other field as you left it.
   */
  folderPickerOpen = $state(false);

  /* ── The Auto-load page (A6 D1, D13) ──────────────────────────────────────── */

  /**
   * Whether the open target's Auto-load page is showing, in place of its Scope page.
   *
   * **A page, not a dialog**, and not a screen either: it is a sub-page of the Assets
   * section, the way an open goal is of Goals, so the rail, the crumbs and the live dock
   * stay where they are and the target is already in hand. It is reached from Assets
   * ({@link openImporter}) and left by going anywhere else — `toSection` and `openTarget`
   * both close it, and stop watching an import on the way out.
   *
   * It is a chat with the importer (A6 D2–D5). On a real target its session list, its
   * composer and the importer's live words are the server's (the importer conversation
   * design, S1–S4); the state picker's scenarios are declared. The form, the model picker
   * and the polled progress panel it used to carry are still here as state
   * ({@link importerPhase}, {@link programLinks}, {@link startScopeImport}) and no longer on
   * screen; they go when the chat has replaced them everywhere.
   */
  importerOpen = $state(false);
  /**
   * The Auto-load chat's sessions, the one on screen and its composer.
   *
   * Handed the target's live feed as a function, so the chat's groups read it where they
   * are derived and an arriving entry moves them. Guarded by target, for
   * {@link liveTargetId}'s reason: one target's feed never shows under another.
   */
  importer = new ImporterSessions(
    undefined,
    () => (this.liveTargetId === this.viewTargetId ? this.liveItems : []),
    () => (this.liveTargetId === this.viewTargetId ? this.liveSkipped : 0),
    // Nothing to send to: which model an import would run on could not be had. Only an
    // answer counts — an import model not asked for yet is not this (`ImporterChat`).
    () => this.importerModel === undefined && this.importModelDetail !== "",
  );
  /**
   * Which half of the Auto-load page is showing: the links and the model, or the import's
   * progress. `importing` once an import has started on this target in this tab.
   */
  importerPhase = $state<ImporterPhase>("form");
  /** True from the click on Start until the server has answered it. */
  importStarting = $state(false);
  /**
   * Why no import started, in the server's words — no harness, a dead picked instance, a
   * target that will not open. Shown beside the form, which stays on screen.
   */
  importStartDetail = $state("");

  /**
   * The program pages the importer will read, as the operator is typing them.
   *
   * **A list of drafts with ids rather than a list of strings**, because Svelte's `{#each}`
   * needs a stable key for a repeatable input list: keyed on the string, two identical
   * half-typed URLs collapse into one row and the operator's cursor jumps. The id is
   * local and never sent.
   *
   * It starts with one empty row, which is what A3 shows: the field is there to be typed
   * into, and an empty list with only an "Add another link" button would make pasting one
   * URL a two-click operation.
   */
  programLinks = $state<{ id: number; url: string }[]>([{ id: 1, url: "" }]);
  #nextLinkId = 2;

  /** The links that would actually be sent: non-empty, trimmed, in order, deduplicated. */
  usableLinks = $derived.by(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const link of this.programLinks) {
      const url = link.url.trim();
      if (url === "" || seen.has(url)) continue;
      seen.add(url);
      out.push(url);
    }
    return out.slice(0, SCOPE_IMPORT_MAX_LINKS);
  });

  /* ── The importer's model (D15) ───────────────────────────────────────────── */

  /**
   * What the server says an import would run on, resolved against the live catalogue.
   *
   * **Read from the server, never written down here.** `modelOption.ts`'s doctrine is the
   * reason and it is worth restating at the one place a constant would have been
   * convenient: a descriptor is observed when the server built its harnesses and replaced
   * wholesale when they are rebuilt, so a model id in this bundle would outlive the
   * catalogue entry it names and this screen would offer a choice the server could not
   * honour. `undefined` means "not asked yet"; `importModelDetail` carries the refusal when
   * there is no harness to resolve against.
   */
  importerModel = $state<ImporterModelView | undefined>(undefined);
  /** Why there is no resolved model, in the server's words. Empty when there is one. */
  importModelDetail = $state("");
  /**
   * Whether the server *answered* that no harness is ready (`ImporterModelUnavailable`), as
   * opposed to the lookup failing some other way — no server at the address, a refusal of
   * another kind. Both leave {@link importerModel} unset; only this one makes "no agent
   * harness is ready" a true sentence.
   */
  importModelNoHarness = $state(false);
  /** The operator's override, or "" for "whatever the server resolved". */
  pickedImportInstanceId = $state("");
  pickedImportModel = $state("");
  importPickerOpen = $state(false);
  importModelQuery = $state("");

  /** The instance the import would use: the operator's pick, else the resolved default. */
  importInstance = $derived.by(() => {
    const wanted =
      this.pickedImportInstanceId !== ""
        ? this.pickedImportInstanceId
        : this.importerModel?.instanceId;
    return this.harnesses.find((entry) => entry.instanceId === wanted);
  });

  /** The model id the import would use, as a string the screen can print. */
  effectiveImportModel = $derived(
    this.pickedImportModel !== ""
      ? this.pickedImportModel
      : this.pickedImportInstanceId !== "" &&
          this.pickedImportInstanceId !== this.importerModel?.instanceId
        ? // Another instance was picked with no model, so the resolved model — which
          // belongs to a different harness's catalogue — says nothing here. The server
          // applies the same rule; this is only what the screen shows meanwhile.
          (this.importInstance?.defaultModel ?? "")
        : (this.importerModel?.model ?? ""),
  );

  /**
   * What the operator has set *of* the importer's model, kept per instance and model.
   *
   * Keyed by instance *and* model, and that is the whole of three of the transition rules:
   * switching model does not carry the outgoing model's choices over, because a different
   * key is read; coming back to a model restores what was set on it; and switching harness
   * cannot mix one instance's options into another's, because the instance is in the key.
   * Only what was *set* is stored; see {@link pickImportModelOption}.
   */
  importModelOptionsByModel = $state<
    Record<string, readonly ModelOptionSelection[]>
  >({});
  /** The import model's catalogue entry, when its instance lists it. */
  importModelView = $derived(
    this.importInstance?.models.find(
      (entry) => entry.id === this.effectiveImportModel,
    ),
  );
  /** What the import model can be asked for beyond its name. Empty for most models. */
  importModelDescriptors = $derived(
    modelOptionDescriptors(this.importModelView),
  );
  /**
   * The bucket {@link importModelOptionsByModel} keeps this instance-and-model's choices in:
   * the *resolved* instance and model, so the server's default instance and that instance
   * named explicitly are one bucket. `\u0000` separates them because it cannot occur in
   * either id.
   */
  importModelOptionKey = $derived(
    `${this.importInstance?.instanceId ?? ""}\u0000${this.effectiveImportModel}`,
  );
  /** What the operator has set on the model an import would use. Nothing, usually. */
  pickedImportModelOptions = $derived(
    this.importModelOptionsByModel[this.importModelOptionKey] ?? [],
  );
  /** Choices the import model has no descriptor for, so they will not be sent. */
  droppedImportModelOptions = $derived(
    droppedModelOptionIds(
      this.importModelDescriptors,
      this.pickedImportModelOptions,
    ),
  );

  /*
   * There is no filtered model list here: **the filter lives in `HarnessChoice`**. What
   * stays here is
   * `importModelQuery`, because the *query* is state that has to survive the picker being
   * closed and reopened; what was derived from it is the component's.
   */

  /* ── The import in progress (D16) ─────────────────────────────────────────── */

  /**
   * The import the panel is watching, or `undefined`.
   *
   * **It carries tool calls and nothing else**, because that is all the contract has: the
   * panel is a receipt for what landed on the target, and there is no field on
   * `ScopeImportView` for narration. A reasoning line cannot reach this screen, because
   * nothing on the server ever captured one.
   */
  scopeImport = $state<ScopeImportView | undefined>(undefined);
  /** Which import is being watched, so a stale poll cannot write over a newer one. */
  scopeImportId = $state("");
  /** The target the import is writing to. Where the three exits lead. */
  scopeImportTargetId = $state("");
  /** A refusal from the import read or the stop, in the server's words. */
  scopeImportDetail = $state("");
  /**
   * The error toast for an import that produced nothing, or could not start.
   *
   * Per D15 this is **not** an error state: the operator is moved on to the target's
   * Scope page and told in a toast, because the target was created and is entirely
   * usable with no scope — the same state as a target created with no links at all.
   * Keeping someone on a dead progress panel to contemplate a failure they cannot fix from
   * there would be worse.
   */
  toast = $state("");
  #stopPolling: (() => void) | undefined;

  selected = $derived(
    this.targets.find((t) => t.id === this.selectedId) ?? this.targets[0],
  );

  /* ── Session ─────────────────────────────────────────────────────────────── */

  /**
   * Opens a session against the server, or lands on the right failure.
   *
   * The two failures are not interchangeable and are not guessed at: a `SessionRefused`
   * is the server saying the password was wrong, and goes on the password field with the
   * field cleared, because a refused password should not sit there inviting a second
   * submit of the same thing. Anything else is "no server answered at this address" and
   * goes on the URL field, with the start command shown underneath.
   */
  async connect() {
    if (this.password.length === 0) return;
    this.connecting = true;
    this.connectDetail = "";
    try {
      if (this.simulateDown) {
        this.connectError = "unreachable";
        this.connectDetail = "simulated by the state picker";
        return;
      }
      const call = await this.client.openSession(this.serverUrl, this.password);
      if (call._tag === "Refused") {
        this.connectError = "password";
        this.password = "";
        return;
      }
      if (call._tag === "Unreachable") {
        this.connectError = "unreachable";
        this.connectDetail = call.detail;
        return;
      }
      this.client.setToken(call.value.token);
      this.connectError = "none";
      this.password = "";
      this.screen = "welcome";
      void this.#startErrorReporting();
      await this.loadTargets();
      // With the target list, so the composer on every open target has an answer to draw;
      // a picker asks again when it opens (fuq, R1-L1), since the models a harness offers
      // move while the server runs.
      await this.loadHarnesses();
      this.releaseRequestedPlace();
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Tries the token a reload left behind, exactly once, at startup.
   *
   * It asks the server rather than trusting the stored string. A token in
   * `localStorage` says only that this browser once had a session — it may have run out,
   * been signed out from another tab, or been ended by a password change, and nothing in
   * the browser can know that without asking. Rendering the Welcome screen on the strength of a stored
   * token would show the operator a target list that is no longer theirs.
   *
   * An `Unauthenticated` answer is a refusal and clears the token. An unreachable server
   * is *not*: the token may still be good, so it is kept and the operator gets the
   * Connect screen with the unreachable state, not a spurious "your session ended".
   */
  async restore() {
    const token = this.client.storedToken();
    if (token === undefined) return;
    this.client.setToken(token);
    const call = await this.client.probe(this.serverUrl);
    if (call._tag === "Ok") {
      this.dialogRoot = call.value.workspaceRoot;
      this.huntRoot = call.value.huntRoot;
      this.screen = "welcome";
      void this.#startErrorReporting();
      await this.loadTargets();
      await this.loadHarnesses();
      // A deep link resumes into the place it named, which is the whole point of the URL
      // carrying one: reloading the tab must not drop you back on the list.
      this.releaseRequestedPlace();
      return;
    }
    if (call._tag === "Refused") {
      // Which sentence: a session that ran out, or one the server no longer holds.
      const expired =
        call.error._tag === "Unauthenticated" &&
        call.error.reason === "expired";
      this.client.setToken(undefined);
      this.screen = "connect";
      this.connectError = expired ? "expired" : "revoked";
      return;
    }
    this.screen = "connect";
    this.connectError = "unreachable";
    this.connectDetail = call.detail;
  }

  /**
   * Asks the server what this tab reports its errors with and, given a DSN, starts the
   * SDK (`errorReporting.ts`; once per tab, whatever signs in after). Not awaited by the
   * sign-in: a server without `BIT_ERROR_DSN` answers `null`, one that does not answer is
   * already the Connect screen's business, and neither should hold up the target list.
   */
  async #startErrorReporting() {
    const call = await this.client.errorReporting(this.serverUrl);
    if (call._tag !== "Ok" || call.value === null) return;
    startErrorReporting(
      call.value,
      () => this.client.currentToken(),
      this.serverUrl,
    );
  }

  /**
   * **Sign out**, the operator's own (round "lan"): the server deletes the session's row,
   * so the token stops working in every tab, then this tab forgets it. A server that cannot
   * be reached still signs this tab out; the row then ends on its own clock.
   */
  async signOutNow() {
    await this.client.signOut(this.serverUrl);
    this.signOut("none");
  }

  signOut(reason: ConnectError = "none") {
    this.client.setToken(undefined);
    this.screen = "connect";
    this.password = "";
    this.connectError = reason;
    // A note about a link followed in the session that just ended. The Connect screen does
    // not render it, so leaving it would make it reappear behind a *later* sign-in.
    this.#retireArrivalNote();
    this.targets = [];
    this.selectedId = "";
    this.viewTargetId = "";
    this.counts = undefined;
    this.viewState = "empty";
    this.viewDetail = "";
    this.runIntentId = "";
    this.runFallback = null;
    this.runDetail = "";
    // The next sign-in may be to another server, whose definitions are its own.
    this.#agentsTargetId = "";
    this.importer.forgetServerAgents();
    this.#clearGoals();
    // The connection carries a bearer that has just been dropped, so it has to go with it:
    // a stream left open on a signed-out session is a credential still in use. What it
    // showed goes too — this is one of the exits where it belongs to a session that no
    // longer exists.
    this.#forgetLive();
  }

  /* ── Targets ─────────────────────────────────────────────────────────────── */

  /**
   * Replaces the rail with what the registry holds.
   *
   * A session that has gone stale between screens signs out with `expired` rather than
   * leaving the last known rows on screen pretending to be current. Losing contact is
   * different: the rows stay and the reconnect banner goes up, which is what that banner
   * is for — "what you see below is the last known state".
   */
  async loadTargets() {
    const call = await this.client.targets(this.serverUrl);
    if (call._tag === "Refused") {
      this.signOut("expired");
      return;
    }
    if (call._tag === "Unreachable") {
      this.reconnecting = true;
      this.bannerDismissed = false;
      this.connectDetail = call.detail;
      return;
    }
    this.reconnecting = false;
    const now = Date.now();
    this.targets = call.value.map((summary) => fromSummary(summary, now));
    if (this.targets.find((t) => t.id === this.selectedId) === undefined) {
      this.selectedId = this.targets[0]?.id ?? "";
    }
  }

  /**
   * Makes a target the selected one, without opening it.
   *
   * One target is mounted at a time — there is no tab row, so no per-tab state to keep —
   * and switching is the target crumb's picker rather than a list of open ones.
   */
  select(id: string) {
    this.selectedId = id;
    this.search = "";
  }

  /**
   * Opens a target: Level 1 gives way to Level 2, and the server opens a database.
   *
   * The screen switches first and the counts follow, so the frame is up while the request
   * is in flight rather than the operator waiting on a blank page for a file to be opened.
   * The header shows its loading state for that moment and never shows the previous
   * target's numbers, because {@link refreshTarget} clears them before it asks.
   *
   * **This is where {@link viewTargetId} moves, and the only place.** Navigating is a
   * decision the operator made; reading a target's counts is a consequence of one. When
   * the same method did both, a read that finished late could move the view to a target
   * nobody had asked for — see {@link refreshTarget}.
   */
  openTarget(id: string) {
    this.#retireArrivalNote();
    // A different target, or the same one reopened, is never the Auto-load page: and if its
    // panel was polling, that poll is about an import this screen is no longer showing.
    if (this.importerOpen) {
      this.stopWatchingImport();
      this.importerOpen = false;
    }
    this.select(id);
    this.screen = "target";
    this.navItem = "goals";
    this.runIntentId = "";
    this.runFallback = null;
    this.runDetail = "";
    this.viewTargetId = id;
    // Cleared before the read, like the counts: between two targets the only honest
    // answer is "reading", and the previous target's objectives must not be on screen.
    this.#clearGoals();
    // Cleared for the same reason the goals are, and *not* read here: the Scope page is
    // one section of several and the operator lands on Goals. Reading the estate of every
    // target they open would spend a request per open on a screen they may never go to.
    // `toSection` asks for it when they do.
    this.#clearEstate();
    void this.refreshTarget(id);
    void this.loadGoals(id);
    // The live transcript, opened before the counts come back, so a run already in
    // progress starts appearing while the header is still loading rather than after it.
    this.watchLive(id);
    // The rail's Agent sessions count (A7 E6), which is on screen on every section.
    void this.loadAgentSessionCounts(id);
    // And Needs you's (round needsyou): the rail's, and the browser tab's.
    void this.needsYou.load(id);
  }

  /**
   * Refreshes the open target: its row and the counts from its own `hunt.sqlite`.
   *
   * **It reads. It does not navigate.** {@link viewTargetId} belongs to
   * {@link openTarget}, and this method only ever asks about the target that field
   * already names. That division is load-bearing rather than tidy-minded, because this
   * method used to assign `viewTargetId` as its first statement — which made the guard
   * below useless to anyone but itself. A guard cannot protect a value from the call
   * that sets it, so a start or a stop refreshing at its tail could land a
   * target the operator had already navigated away from: the header blanked, but the
   * composer went on showing *that* target's run, offering *that* target's transcript,
   * and pointing its Stop button at *that* target's attempt while a different target was
   * on screen. A Stop that acts on something not on screen is misattribution at the UI
   * layer, which is the one thing this product may not do.
   *
   * So a refresh of a target that is not in view has nothing to refresh, and says so by
   * doing nothing. The guard after the request then does the job it was written for: an
   * answer about a target the operator has since left.
   *
   * Three refusals, each landing somewhere different, because they are different facts:
   *
   * - `TargetNotFound` — the link is stale or the id is not an id. Back to the list; there
   *   is nothing to show a header for.
   * - `TargetUnavailable` — the target exists and will not open. The header stays, saying
   *   so in the server's own words, which are the same words the rail dims the row with.
   *   It is deliberately *not* a bounce to the list: the operator asked about this target
   *   and the answer is about this target.
   * - `Unauthenticated` — the session went while we were looking. Sign out as expired
   *   rather than leave a screen that cannot be refreshed.
   *
   * The response carries the target's own row, so this also refreshes the rail entry it
   * came from: a deep link into a cold tab has a name and a scope note before the list
   * has loaded.
   */
  async refreshTarget(id: string) {
    // Asked before anything is written, so a refresh for a target that has gone off
    // screen cannot clear the counts of the one that replaced it, cannot show it a
    // loading state, and does not spend a request it would only discard below.
    if (this.viewTargetId !== id) return;
    // Cleared before the request, not after it: between two targets there is a moment
    // where the only honest answer is "reading", and stale counts in that moment are the
    // exact thing this screen must never show.
    this.counts = undefined;
    this.viewDetail = "";
    this.viewState = "loading";

    const call = await this.client.target(this.serverUrl, id);
    // A second open may have overtaken this one. Whatever came back is about a target the
    // operator has already left, so it is dropped rather than rendered.
    if (this.viewTargetId !== id) return;

    if (call._tag === "Unreachable") {
      this.viewState = "unreachable";
      this.viewDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      const error = call.error;
      const detail =
        "detail" in error && typeof error.detail === "string"
          ? error.detail
          : "";
      if (error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      if (error._tag === "TargetNotFound") {
        await this.#targetIsGone(id);
        return;
      }
      this.viewState = "unavailable";
      this.viewDetail = detail;
      return;
    }

    const now = Date.now();
    const row = fromSummary(call.value.target, now);
    this.targets = this.targets.some((target) => target.id === row.id)
      ? this.targets.map((target) => (target.id === row.id ? row : target))
      : [...this.targets, row];
    this.counts = call.value.counts;
    this.liveRecoveries = call.value.recoveries;
    this.viewState = "ready";
  }

  /**
   * The fallback for a target this server's registry does not hold: the list, and a
   * sentence saying so.
   *
   * Design D5's first case, and it arrives two ways that have to behave alike. A URL names
   * a target that has gone, which is the bookmark the design is about; or the operator
   * clicks a rail row for a target something else removed while this tab held the list.
   * Both end up here through {@link refreshTarget}'s `TargetNotFound`, and the sentence is
   * true of both without accusing either — it says what this server has, not what the
   * operator did.
   *
   * There is also a third way in, {@link confirmOpenGoal}'s own `TargetNotFound`, which is
   * why this is a method rather than a branch. A deep link to a goal on a target that has
   * gone asks about both at once, and the two answers must not be two different screens.
   *
   * The note is set **before** the list is read, so the sentence is up while the read is in
   * flight rather than arriving after it: the operator has just been moved, and that is the
   * moment the explanation is worth having.
   */
  async #targetIsGone(id: string) {
    this.viewState = "empty";
    this.screen = "welcome";
    // There is no target to watch any more. Forgotten rather than left running against a
    // deep link to something the registry does not hold.
    this.#forgetLive();
    this.arrivalNote = targetGoneNote(id);
    await this.loadTargets();
  }

  /**
   * Opens a target with the prototype's counts and goals and no request, for the state
   * picker.
   *
   * The picker's job is to reach a UI state without reproducing the conditions that cause
   * it, and its rows are mock rows that no server has heard of — so asking the server
   * about one would land on `TargetNotFound` and bounce back to the list. This is the same
   * shortcut `reset()` is: real where it can be, declared where it cannot.
   */
  previewTarget(id: string) {
    this.#retireArrivalNote();
    this.select(id);
    this.screen = "target";
    this.viewTargetId = id;
    this.counts = previewCounts;
    this.viewState = "ready";
    this.viewDetail = "";
    // Declared, not read: this target is a mock row, so asking the server for its goals
    // would land on `TargetNotFound`, and not asking would leave the Goals page reading
    // for ever. Marked `ready` for the target on screen, with the two rows `previewCounts`
    // says it has.
    this.#clearGoals();
    this.goals = previewGoals(id);
    this.goalsTargetId = id;
    this.goalsState = "ready";
  }

  /**
   * Remembers the place a URL asked for, to land on once there is a session.
   *
   * Two strings, split along what `App` can read: `targetId` is the part it can check
   * against the registry, `path` is text it only carries. See {@link requestedPath} for
   * why the place does not arrive here parsed.
   */
  /**
   * Retires a standing arrival note, because the operator has gone somewhere of their own
   * choosing.
   *
   * Called at the head of every method that moves the app: {@link openTarget},
   * {@link toSection}, {@link toAllTargets}, {@link openGoal},
   * {@link toSettings}, {@link openImporter}, {@link previewTarget}. The sentence is about
   * where a link *sent* them, so the moment they pick a destination themselves it has
   * stopped being about anything on screen.
   *
   * **At the head, and that is load-bearing.** Each of D5's three fallbacks navigates to
   * the place it falls back to and *then* writes its note, so the clear has to happen on
   * the way in or the fallback would erase its own sentence. A clear at the tail would have
   * worked for two of the three and silently not for the one that matters.
   *
   * A method rather than nine assignments, so that the reason is written once and the next
   * navigation someone adds has somewhere to find it.
   */
  #retireArrivalNote() {
    this.arrivalNote = "";
  }

  /** Puts away a note the operator has read. The route's banner offers this. */
  dismissArrivalNote() {
    this.arrivalNote = "";
  }

  requestPlace(targetId: string, path: string) {
    this.requestedTargetId = targetId;
    this.requestedPath = path;
  }

  /**
   * Releases the place a URL asked for, if its target is one this server has.
   *
   * Called after the list is loaded, by both ways in — a fresh sign-in and a resumed
   * session — because a link should land in the same place either way.
   *
   * A target the registry does not hold is dropped *here*, before anything is opened: the
   * list is already on screen, and it is the honest answer to "that target is not on this
   * server". The check is in `App` rather than in the route because it is the one question
   * about a held link that `App` is the authority on.
   *
   * **It is no longer dropped silently**, which is design D5 and the whole of S5. The
   * operator asked for something specific by following a link, waited behind the Connect
   * screen for it, and used to be left on a target list with nothing said and the address
   * bar quietly tidied to `/`. {@link arrivalNote} gets the sentence instead, and the route
   * is what puts it on screen. The target is *not* opened to find this out: the registry is
   * already in hand, so the refusal costs no request and there is no flash of a target on
   * its way to being refused.
   *
   * Only the target is checked, because only the target is a question `App` can answer
   * without the grammar. A held path whose *goal* or *chat* has gone is replayed and
   * answered by {@link confirmOpenGoal} and {@link openImporterSession} once the place is
   * being applied.
   *
   * The release happens whether or not anything is listening. A second shell, or a test,
   * can hold a place, reach this moment and simply never replay it — no screen moves and
   * nothing is left pending, which is the correct behaviour for a harness with no router.
   */
  releaseRequestedPlace() {
    const id = this.requestedTargetId;
    const path = this.requestedPath;
    this.requestedTargetId = "";
    this.requestedPath = "";
    if (id === "" || path === "") return;
    if (!this.targets.some((target) => target.id === id)) {
      this.arrivalNote = targetGoneNote(id);
      return;
    }
    this.replayPath = path;
  }

  /**
   * Takes the released path, and leaves nothing behind.
   *
   * Once, because a place is replayed once. The route reads this from an effect, and an
   * effect re-runs: a path that stayed put would replay the link again the next time
   * anything that effect reads moved, pulling the operator back to a page they had left.
   */
  takeReplayPath(): string {
    const path = this.replayPath;
    this.replayPath = "";
    return path;
  }

  /** The sidenav footer's Settings button: Target settings, on Goal defaults (A10). */
  toSettings() {
    this.openTargetSettings();
  }

  /**
   * Moves to a section of the open target.
   *
   * Choosing Goals from inside one goal means the list, not the same page, so it closes
   * the goal as well.
   *
   * **A read transcript is closed for the same reason, and that is not a second rule.** A
   * transcript is a record showing inside a section, exactly as an open goal is, so leaving
   * the section puts it away. If `transcriptAttemptId` outlived the section, the URL would
   * go on claiming `/t/<id>/attempts/<id>` over a section with no attempt in hand, and Back
   * could not pass a plain section entry: the stale attempt path would be pushed straight
   * back. A section the operator chose names no attempt.
   *
   * The attempt itself is not forgotten: it is on its intent's attempt card, from which it
   * is read again. What is dropped is the reading, not the attempt.
   */
  toSection(id: string) {
    this.#retireArrivalNote();
    // Going to a section — Assets included — leaves the Auto-load page, and stops watching
    // the import its panel was showing. The import runs on: nothing here ever drove it.
    if (this.importerOpen) {
      this.stopWatchingImport();
      this.importerOpen = false;
    }
    this.navItem = id;
    // Going to a section is going to its list: an open check session is left (A7 E9).
    this.triage.closeSession();
    this.reports.closeSession();
    // Nor is one rule or fact open (round savepause1): `applyPlace` opens the one it names.
    this.constraints.openId = "";
    this.facts.openId = "";
    if (id === "goals") this.closeGoal();
    // Before any of the reads below, and before `applyPlace`'s attempt case calls
    // `loadTranscript` — which sets the id synchronously, so that one case gets its
    // transcript back on the same tick and nothing flickers.
    this.#closeTranscript();
    /*
     * The scope is read when the operator goes to look at it, on every visit rather than
     * once: it is what the next attempt will be told, and the importer or another tab may
     * have written to it since.
     */
    if (id === "assets" && this.viewTargetId !== "") {
      this.scopeRefusal = "";
      this.scopeRefusalContradiction = false;
      void this.loadScope(this.viewTargetId);
      void this.loadImporterSessions(this.viewTargetId);
      void this.targetOption.load(this.viewTargetId);
    }
    // Read on every visit: a goal agent edits its goal while the operator is elsewhere
    // (round goaldef, review 2 L2). Not while the read `openTarget` began is still out.
    if (
      id === "goals" &&
      this.viewTargetId !== "" &&
      this.goalsState !== "loading"
    ) {
      void this.loadGoals(this.viewTargetId);
    }
    // Read on every visit, without the last one's settled lines (round needsyou). A dialog
    // left open on another page's intent does not follow the operator here.
    if (id === "needs-you" && this.viewTargetId !== "") {
      this.clearRunChoice();
      this.closeIntentDialog();
      this.needsYou.visit(this.viewTargetId);
    }
    // Read on every visit: agents save facts while the operator is elsewhere.
    if (id === "facts" && this.viewTargetId !== "") {
      void this.facts.load(this.viewTargetId);
    }
    // The Findings list (findings loop F6a), read on every visit: a confirmation stores one
    // while the operator is elsewhere. Going to the section is going to its list.
    if (id === "findings" && this.viewTargetId !== "") {
      this.findings.close();
      void this.findings.load(this.viewTargetId);
    }
    // The Surface graph (SGP): read on arrival; a visit to a tree already read re-reads its
    // counts, as Refresh does. While it is open its asset figures follow the record
    // ({@link #refreshAssetsFor}); nothing else on it updates on its own.
    if (id === "surface" && this.viewTargetId !== "") {
      // A refusal belonged to the control the operator left.
      this.scopeRefusal = "";
      this.scopeRefusalContradiction = false;
      if (
        this.surfaceGraph.targetId === this.viewTargetId &&
        this.surfaceGraph.readState === "ready"
      )
        void this.surfaceGraph.refresh();
      else this.surfaceGraph.arrive(this.viewTargetId, {});
    }
    // The Observations page and the Event log (round obev): the list as it was left, re-read.
    // A link's own filters follow, from `applyPlace`.
    if (id === "observations" && this.viewTargetId !== "")
      this.observations.visit(this.viewTargetId);
    if (id === "events" && this.viewTargetId !== "")
      this.eventLog.visit(this.viewTargetId);
    // Read on every visit: workers propose constraints while the operator is elsewhere.
    if (id === "constraints" && this.viewTargetId !== "") {
      void this.constraints.load(this.viewTargetId);
    }
    // Read on every visit: "what is running right now" is the one question this list answers.
    if (id === "agent-sessions" && this.viewTargetId !== "") {
      void this.loadHarnesses();
      void this.loadAgentSessions(this.viewTargetId);
    }
  }

  /**
   * The check session open on Agent sessions, as its address names it; `undefined` for the
   * list (A7 E9, E10).
   */
  get checkSessionOpen():
    { readonly check: CheckSessionKind; readonly runId: string } | undefined {
    if (this.triage.sessionRunId !== "")
      return { check: "triage", runId: this.triage.sessionRunId };
    if (this.reports.sessionRunId !== "")
      return {
        check:
          this.reports.sessionStage === "triage"
            ? "report-triage"
            : "report-review",
        runId: this.reports.sessionRunId,
      };
    return undefined;
  }

  /** Opens one check session on Agent sessions: from its row, a link, or the address bar. */
  showCheckSession(check: CheckSessionKind, runId: string) {
    // Its note would make the route rename the list's history entry instead of adding one.
    this.#retireArrivalNote();
    if (this.navItem !== "agent-sessions") this.toSection("agent-sessions");
    this.triage.closeSession();
    this.reports.closeSession();
    if (check === "triage") void this.triage.openSession(runId);
    else
      void this.reports.openSession(
        runId,
        check === "report-triage" ? "triage" : "review",
      );
  }

  /** Back above target scope, to every target. */
  toAllTargets() {
    this.#retireArrivalNote();
    this.search = "";
    this.screen = "welcome";
  }

  /* ── Goals ───────────────────────────────────────────────────────────────── */

  /** Puts every goal field back where a fresh target leaves it. */
  /**
   * Forgets the open target's scope.
   *
   * Called when the target changes, before the new read goes out, for
   * {@link #clearGoals}'s reason: between two targets the only honest answer is "reading",
   * and one client's scope must never be on screen under another client's name.
   */
  #clearEstate() {
    this.scope = undefined;
    this.scopeTargetId = "";
    this.scopeState = "idle";
    this.scopeDetail = "";
    this.importerIndex = [];
    this.importerIndexTargetId = "";
    this.entryEffect = "in";
    this.entryKind = "subtree";
    this.entryValue = "";
    this.scopeRefusal = "";
    this.scopeRefusalContradiction = false;
    this.scopeBusy = false;
    this.scopeEntryToRemove = "";
    this.scopeBlockOpen = false;
  }

  #clearGoals() {
    this.goals = [];
    this.goalsTargetId = "";
    this.goalsState = "idle";
    this.goalsDetail = "";
    this.openGoalId = "";
    this.openGoalTab = DEFAULT_GOAL_TAB;
    this.targetSettingsPage = "goal-defaults";
    this.openAgentName = "";
    this.agentFolder.clear();
    this.openBriefMoment = "";
    this.briefFolder.clear();
    this.facts.clear();
    this.findings.clear();
    this.observations.clear();
    this.eventLog.clear();
    this.constraints.clear();
    this.needsYou.clear();
    this.surfaceGraph.clear();
    this.goalSettings.clear();
    this.goalSettingsFrom = "defaults";
    this.goalPinning = [];
    this.goalPausing = [];
    this.goalPauseDetail = "";
    this.goalRowActionDetail = "";
    this.goalDialogOpen = false;
    this.goalTitle = "";
    this.goalCreating = false;
    this.goalCreateDetail = "";
    this.goalEndOpen = false;
    this.goalEndStatus = "completed_met";
    this.goalEndReason = "";
    this.goalEnding = false;
    this.goalEndDetail = "";
    this.#clearIntents();
    this.#clearGoalBriefing();
    this.#clearPlanRounds();
    this.#clearGoalConversation();
  }

  /**
   * Puts every planner-round field back where a fresh goal leaves it.
   *
   * {@link runningRounds} is **not** cleared here, for the reason {@link runs} is not: it
   * is a fact about the process rather than about the goal on screen, and blanking it on
   * every navigation would make the control forget a round is in flight for as long as the
   * next poll takes.
   */
  #clearPlanRounds() {
    this.planRounds = [];
    this.planRoundsGoalId = "";
    this.openRoundId = "";
    this.planRoundsState = "idle";
    this.planRoundsDetail = "";
    this.planStarting = false;
    this.planDetail = "";
    this.planRefusalSize = undefined;
    this.planRefusalCeiling = undefined;
    this.roundStopping = "";
    this.roundStopDetail = "";
    this.butlerStopping = "";
    this.butlerStopDetail = "";
    this.yolo.clear();
  }

  /**
   * Puts every goal-conversation field back where a fresh goal leaves it.
   *
   * {@link goalTurns} is cleared with the rest, which is what it means for the operator's
   * own messages to be this tab's and not the record's: navigating away loses them, and the
   * harness's copy is what a later visit replays.
   *
   * It also **ends the visit**: {@link #goalConversationVisit} moves on, so every reply
   * still in flight for the conversation being cleared is discarded when it lands instead of
   * being installed over the next one's. See that field for the navigation that needs it.
   */
  #clearGoalConversation() {
    this.#clearGoalChat();
    // Kept across a switch between the goal's sessions, where it shows under its own one
    // only (slice 6b); gone with the goal.
    this.goalAnswerNotice = undefined;
    this.goalModelNotice = undefined;
    this.goalModelFailure = undefined;
    this.goalSessionId = undefined;
    this.goalSessionAccepted = "";
    this.goalNewSession = false;
    this.goalSessions = [];
    this.goalSessionsGoalId = "";
    this.goalSessionsDetail = "";
    this.goalSessionEnding = "";
    this.goalSessionEndDetail = "";
    this.plannerChannels = undefined;
    this.plannerChannelsDetail = "";
    this.plannerQuestionDetail = {};
    this.plannerQuestionBusy = [];
    this.plannerQuestionAnswered = "";
    this.goalChatOpening = undefined;
    this.#goalChatOpeningRetry?.();
    this.#goalChatOpeningRetry = undefined;
  }

  /**
   * The chat's own half: what one session's transcript and composer hold (slice 6a).
   * `keepDraft` leaves the words and files in the box: the goal's first chat opened by
   * itself around them (round chatquestion).
   */
  #clearGoalChat(keepDraft = false) {
    this.#goalConversationVisit += 1;
    this.goalConversation = undefined;
    this.goalConversationGoalId = "";
    this.goalConversationState = "idle";
    this.goalConversationDetail = "";
    this.goalConversationFloor = undefined;
    this.goalConversationThrough = 0;
    if (!keepDraft) this.goalMessage = "";
    this.goalSending = false;
    this.goalSendDetail = "";
    this.goalSessionNote = "";
    this.goalAgentRuntime = undefined;
    this.goalTurns = [];
    this.goalSessionPick = undefined;
    if (!keepDraft) this.goalFiles.clear();
    this.goalQuestion = undefined;
    this.goalQuestionBusy = false;
    this.goalQuestionRefusal = undefined;
  }

  /** Puts every goal-briefing field back where a fresh goal leaves it. */
  #clearGoalBriefing() {
    this.goalBriefing = undefined;
    this.goalBriefingGoalId = "";
    this.goalBriefingState = "idle";
    this.goalBriefingDetail = "";
    this.goalBriefingSize = undefined;
    this.goalBriefingCeiling = undefined;
  }

  /** Puts every intent field back where a fresh goal leaves it. */
  #clearIntents() {
    this.intents = [];
    this.intentRunOrder = undefined;
    this.intentsGoalId = "";
    this.goalGlanceView = undefined;
    this.intentShown = null;
    this.intentsState = "idle";
    this.intentsDetail = "";
    this.intentsRead = false;
    this.intentPageId = "";
    this.intentFormOpen = false;
    this.intentQuestion = "";
    this.intentAnchors = [];
    this.intentDimension = "";
    this.intentNodes = "";
    this.intentCreating = false;
    this.intentCreateDetail = "";
    this.goalObservations = [];
    this.goalObservationsState = "idle";
    this.intentDialog = null;
    this.intentDialogText = "";
    this.intentDialogBusy = false;
    this.intentDialogDetail = "";
    this.intentExpanded = "";
    // The run box was aimed at one of these intents; with them gone it points at nothing.
    this.runIntentId = "";
  }

  /**
   * The sentence for a refusal the server sent, or the fallback when it sent none.
   *
   * A signed-out session is not a sentence: it leaves the screen, so the caller checks
   * for it first and this is only reached by the refusals that stay on the page.
   */
  #refusalText(error: object, fallback: string): string {
    // A stop the goal agent's approved request got to first (slice 6a fix 4, L4): the
    // approval's time, said here in the operator's own time zone (slice 6b).
    if (
      "alreadyStoppedAtGoalAgentRequest" in error &&
      typeof error.alreadyStoppedAtGoalAgentRequest === "number"
    )
      return alreadyStoppedSentence(error.alreadyStoppedAtGoalAgentRequest);
    return "detail" in error && typeof error.detail === "string"
      ? error.detail
      : fallback;
  }

  /**
   * Reads the target's goals into {@link goals}.
   *
   * **It reads. It does not navigate**, and for the same reason {@link refreshTarget}
   * does not: it asks about the target the view already names, and an answer for a target
   * the operator has since left is dropped rather than rendered. `goalsState` goes to
   * `loading` first and the list is kept while it does *if it is this target's*, so a
   * refresh after creating a goal does not blank the page the operator is looking at.
   */
  async loadGoals(id: string) {
    if (this.viewTargetId !== id) return;
    if (this.goalsTargetId !== id) {
      this.goals = [];
      this.goalsTargetId = id;
    }
    this.goalsState = "loading";
    this.goalsDetail = "";

    const call = await this.client.goals(this.serverUrl, id);
    if (this.viewTargetId !== id) return;

    if (call._tag === "Unreachable") {
      this.goalsState = "failed";
      this.goalsDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.goalsState = "failed";
      this.goalsDetail = this.#refusalText(
        call.error,
        "This target's goals could not be read.",
      );
      return;
    }
    this.goals = call.value.goals.map((goal) => ({ ...goal }));
    this.goalsState = "ready";
  }

  /* ── The scope ───────────────────────────────────────────────────────────────── */

  /** Reads the open target's authored scope, and the block an agent would be given. */
  async loadScope(id: string) {
    if (this.viewTargetId !== id) return;
    if (this.scopeTargetId !== id) {
      this.scope = undefined;
      this.scopeTargetId = id;
    }
    this.scopeState = "loading";
    this.scopeDetail = "";

    const call = await this.client.scope(this.serverUrl, id);
    if (this.viewTargetId !== id) return;

    if (call._tag === "Unreachable") {
      this.scopeState = "failed";
      this.scopeDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.scopeState = "failed";
      this.scopeDetail = this.#refusalText(
        call.error,
        "This target's scope could not be read.",
      );
      return;
    }
    this.scope = call.value;
    this.scopeState = "ready";
  }

  /**
   * Reads the scope again behind the page (round contexts4): the block an agent is given
   * says what it may do with what it reaches, and that is set elsewhere too. A read that
   * fails leaves what is there, and nothing on the page says it is reading.
   */
  async #refreshScopeQuietly(id: string): Promise<void> {
    if (this.scopeTargetId !== id || this.scopeState !== "ready") return;
    const before = this.scope;
    const call = await this.client.scope(this.serverUrl, id);
    // An entry the operator added meanwhile answered with a newer scope: that one stays.
    if (
      call._tag === "Ok" &&
      this.viewTargetId === id &&
      this.scopeState === "ready" &&
      this.scope === before
    )
      this.scope = call.value;
  }

  /** The open Scope page: its lists and block, and what agents may do with what they reach. */
  #refreshScopePage(targetId: string): void {
    if (this.navItem !== "assets") return;
    void this.#refreshScopeQuietly(targetId);
    void this.targetOption.refresh();
  }

  /**
   * Reads the open target's importer sessions, and brings the Auto-load page into line if
   * it is open.
   *
   * A failed read is silent and keeps what the page already holds (see
   * {@link importerIndex}): the index is how an operator finds a session again, and nothing
   * about the Scope page is wrong because it could not be listed.
   */
  async loadImporterSessions(id: string) {
    if (this.viewTargetId !== id) return;
    const call = await this.client.importerSessions(this.serverUrl, id);
    if (this.viewTargetId !== id) return;
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") this.signOut("expired");
      return;
    }
    if (call._tag === "Unreachable") return;
    this.importerIndex = call.value.sessions;
    this.importerIndexTargetId = id;
    if (this.importerOpen) this.importer.syncIndexed(this.#indexedSessions());
  }

  /** Drops a session's retry status: something newer has happened on it. */
  #forgetRetry(scope: string | undefined) {
    if (scope === undefined || !(scope in this.liveRetry)) return;
    this.liveRetry = Object.fromEntries(
      Object.entries(this.liveRetry).filter(([key]) => key !== scope),
    );
  }

  /** The index as the Auto-load page holds sessions, harness names resolved. */
  #indexedSessions() {
    return this.importerIndex.map((view) => {
      const listed = this.harnesses.find(
        (entry) => entry.instanceId === view.harnessInstanceId,
      );
      return indexedSession(
        view,
        listed?.displayName ?? view.harnessInstanceId ?? "Unknown harness",
        // Gone only once the listing has said what is here: until then every instance is
        // merely unknown. A session recorded without an instance has nothing to compare.
        this.harnessesLoaded &&
          view.harnessInstanceId !== null &&
          listed === undefined
          ? view.harnessInstanceId
          : undefined,
      );
    });
  }

  /**
   * The Auto-load page's way to the server for one target (the importer conversation
   * design, S3): its composer posts through this, and an accepted message reads the session
   * list again so the session it landed in is listed with the server's figures.
   *
   * The model pick goes with an *opening* message exactly as `startScopeImport` sends it —
   * absent unless the operator overrode something — and never with a later one: a session
   * keeps the model it was opened on.
   */
  #importerServer(targetId: string): ImporterServer {
    return conversationServer(
      {
        signOut: () => this.signOut("expired"),
        refusalText: (error, fallback) => this.#refusalText(error, fallback),
        moved: () => this.#agentSessionsMoved(targetId),
        highWater: () => this.#activityHighWater() ?? 0,
        reread: () => this.loadImporterSessions(targetId),
        wait: (ms) =>
          new Promise<void>((resolve) => {
            this.countdown.after(ms, resolve);
          }),
        after: (ms, then) => this.countdown.after(ms, then),
        parked: {
          read: () => this.parkedStore.read(this.serverUrl, targetId),
          write: (parked) =>
            this.parkedStore.write(this.serverUrl, targetId, parked),
        },
        harnessName: (instanceId) =>
          this.harnesses.find((entry) => entry.instanceId === instanceId)
            ?.displayName ?? instanceId,
        harnessDriver: (instanceId) =>
          this.harnesses.find((entry) => entry.instanceId === instanceId)
            ?.driver,
        modelName: (instanceId, model) =>
          modelNameIn(this.harnesses, { instanceId }, model),
        modelDescriptors: (instanceId, model) =>
          modelDescriptorsIn(this.harnesses, { instanceId }, model),
      },
      this.#importerEndpoints(targetId),
    );
  }

  /**
   * The importer's routes for one target, as the generic chat server takes them: thin
   * calls to the client, keyed by import id.
   *
   * The model pick goes with an *opening* message exactly as `startScopeImport` sends it —
   * absent unless the operator overrode something — and never with a later one: a session
   * keeps the model it was opened on.
   */
  #importerEndpoints(
    targetId: string,
  ): ConversationEndpoints<ImporterTurnAccepted> {
    const url = () => this.serverUrl;
    return {
      open: async (text, agentId, files) => {
        // The Reasoning column's choices go with the opening message, normalised against
        // the descriptors this tab holds and absent when nothing was set — as
        // `startScopeImport` sends them. They were dropped here before U3.
        const importOptions = explicitModelOptionSelections(
          this.importModelDescriptors,
          this.pickedImportModelOptions,
        );
        const call = await this.client.openImporterConversation(
          url(),
          targetId,
          {
            text,
            ...(agentId === undefined ? {} : { agentId }),
            ...(this.pickedImportInstanceId !== "" ||
            this.pickedImportModel !== "" ||
            importOptions !== undefined
              ? {
                  importModel: {
                    ...(this.pickedImportInstanceId === ""
                      ? {}
                      : { instanceId: this.pickedImportInstanceId }),
                    ...(this.pickedImportModel === ""
                      ? {}
                      : { model: this.pickedImportModel }),
                    ...(importOptions === undefined
                      ? {}
                      : { modelOptions: importOptions }),
                  },
                }
              : {}),
          },
          files,
        );
        return { call, modelOptions: importOptions ?? [] };
      },
      send: (importId, text, urgency, files) =>
        this.client.sendImporterMessage(
          url(),
          targetId,
          importId,
          text,
          urgency,
          files,
        ),
      history: (importId) =>
        this.client.importerMessages(url(), targetId, importId),
      stop: (importId) =>
        this.client.stopImporterTurn(url(), targetId, importId),
      stopAll: (importId) =>
        this.client.stopImporterAll(url(), targetId, importId),
      stopSubagent: (importId, callId) =>
        this.client.stopImporterSubagent(url(), targetId, importId, callId),
      answerQuestion: (importId, questionId, answers) =>
        this.client.answerImporterQuestion(
          url(),
          targetId,
          importId,
          questionId,
          answers,
        ),
      dismissQuestion: (importId, questionId) =>
        this.client.dismissImporterQuestion(
          url(),
          targetId,
          importId,
          questionId,
        ),
      switchModel: (importId, draft) =>
        this.client.switchImporterModel(url(), targetId, importId, draft),
      activity: (importId) =>
        this.client.importerActivity(url(), targetId, importId),
      context: (importId, breakdown) =>
        this.client.importerContext(url(), targetId, importId, breakdown),
      accepted: importerTurnAccepted,
      ended: "import_ended",
    };
  }

  /**
   * Applies whatever the server answered a scope change with.
   *
   * Every scope mutation answers with the **whole scope**, because every one of them moves
   * the block the operator is checking beside the list. Shared by all four actions so
   * there is one place that decides what a successful change does to the screen, and one
   * place that turns a refusal into the sentence beside the control.
   *
   * A refusal is not a failed read: {@link scopeState} stays `ready` and the list on
   * screen stays exactly as it was, because the server refused and therefore changed
   * nothing. Setting `failed` here would blank a correct list over a rejected keystroke.
   */
  async #applyScopeChange(
    id: string,
    call: Awaited<ReturnType<ServerClient["labelScope"]>>,
  ): Promise<boolean> {
    if (this.viewTargetId !== id) return false;

    if (call._tag === "Unreachable") {
      this.scopeRefusal = "No server answered at this address.";
      this.scopeRefusalContradiction = false;
      return false;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return false;
      }
      this.scopeRefusal = this.#refusalText(
        call.error,
        "That scope change was refused.",
      );
      // The one refusal in the whole flow, and the only place A4 spends danger red.
      this.scopeRefusalContradiction =
        "reason" in call.error && call.error.reason === "contradiction";
      return false;
    }
    this.scope = call.value;
    this.scopeTargetId = id;
    this.scopeState = "ready";
    this.scopeRefusal = "";
    this.scopeRefusalContradiction = false;
    return true;
  }

  /**
   * Adds the entry in the form.
   *
   * The value goes as typed. Normalising here would be a second implementation of a rule
   * that has one, and the server's refusal names the remedy — "write the apex alone",
   * "add it as a CIDR entry instead" — which is worth more than the round trip saves.
   */
  async addScopeEntry() {
    const id = this.viewTargetId;
    const value = this.entryValue.trim();
    if (id === "" || value === "" || this.scopeBusy) return;

    this.scopeBusy = true;
    this.scopeRefusal = "";
    this.scopeRefusalContradiction = false;
    const call = await this.client.addScopeEntry(this.serverUrl, id, {
      effect: this.entryEffect,
      kind: this.entryKind,
      value,
    });
    this.scopeBusy = false;
    if (await this.#applyScopeChange(id, call)) {
      // Cleared only on success, so a refused value stays in the box for the operator to
      // fix rather than having to be retyped from the error message.
      this.entryValue = "";
      // An entry moves the verdict on assets already recorded: the rail's "not covered"
      // badge is read again. The same rule as {@link removeScopeEntry}.
      await this.#scopeMoved(id);
    }
  }

  /**
   * Asks to delete one entry. Nothing is sent: the screen shows the question, and
   * {@link confirmRemoveScopeEntry} is what sends it.
   */
  askToRemoveScopeEntry(entryId: string) {
    if (this.scopeBusy) return;
    this.scopeEntryToRemove = entryId;
  }

  /** Drops the question without deleting anything. */
  cancelRemoveScopeEntry() {
    if (this.scopeBusy) return;
    this.scopeEntryToRemove = "";
  }

  /**
   * Deletes the entry the operator was asked about.
   *
   * The question closes whichever way the server answers (see {@link removeScopeEntry}).
   * A refusal is shown beside the Add form, which the screen keeps in view, rather than
   * inside a dialog that would have to hold an error slot of its own for one rare outcome.
   */
  async confirmRemoveScopeEntry() {
    const entryId = this.scopeEntryToRemove;
    if (entryId === "") return;
    await this.removeScopeEntry(entryId);
  }

  /**
   * Removes one entry.
   *
   * This is the `DELETE`, not the question: it does not ask. The screen reaches it only
   * through {@link confirmRemoveScopeEntry}.
   *
   * The rail's "not covered" badge is re-read afterwards, as {@link labelScope} does,
   * because removing an entry moves the verdict on every asset it covered and that verdict
   * is derived by the server at read time.
   *
   * **The question is closed while the request still counts as in flight**, so the
   * dialog's working state hands straight to a closed dialog and the confirm button is
   * never drawn clickable again over an entry that has just been deleted.
   */
  async removeScopeEntry(entryId: string) {
    const id = this.viewTargetId;
    if (id === "" || this.scopeBusy) return;
    this.scopeBusy = true;
    this.scopeRefusal = "";
    this.scopeRefusalContradiction = false;
    const call = await this.client.removeScopeEntry(
      this.serverUrl,
      id,
      entryId,
    );
    const applied = await this.#applyScopeChange(id, call);
    this.scopeEntryToRemove = "";
    this.scopeBusy = false;
    if (applied) await this.#scopeMoved(id);
  }

  /**
   * Promotes, excludes or withdraws a label on one host or one asset.
   *
   * One method for all six combinations, because it is one control with two directions
   * and an undo. **It never touches the typed entries**, which is what lets the operator
   * carve one host out of their own exclusion and still see the exclusion they wrote.
   *
   * The Surface graph's assets are re-read afterwards, not patched: a host label covers
   * every asset on that host — present and future — so one click can change the state of
   * rows the operator did not click, and guessing which from here would be a second
   * implementation of the ladder. Its Exclude and Include are this method's callers, with
   * the Scope page's "Set by hand" list.
   */
  async labelScope(draft: ScopeLabelDraft) {
    const id = this.viewTargetId;
    if (id === "" || this.scopeBusy) return;
    this.scopeBusy = true;
    this.scopeRefusal = "";
    this.scopeRefusalContradiction = false;
    const call = await this.client.labelScope(this.serverUrl, id, draft);
    this.scopeBusy = false;
    if (await this.#applyScopeChange(id, call)) await this.#scopeMoved(id);
  }

  /**
   * The operator changed the scope here: what is derived from it is read again — the
   * rail's counts, and the Surface graph's assets and chips while that page is open (a
   * graph nobody is looking at is read when it is next visited).
   */
  async #scopeMoved(id: string): Promise<void> {
    if (this.viewTargetId !== id) return;
    void this.#refreshCountsQuietly(id);
    if (this.navItem === "surface" && this.surfaceGraph.targetId === id)
      await this.surfaceGraph.assetsMoved();
  }

  /**
   * Opens one goal from the list, and asks the server for its current counts.
   *
   * The row on hand is shown at once rather than after the round trip, since it is the
   * same goal a moment ago; the read then replaces it, because a run that finished since
   * the list was loaded has changed the numbers under it.
   */
  openGoal(
    goalId: string,
    tab: GoalTab = DEFAULT_GOAL_TAB,
    /** The goal-agent session a link names (slice 6a), for the Chat tab. */
    session?: string,
  ) {
    this.#retireArrivalNote();
    // Another goal's attempt page is not this goal's (bug-forge C3): it goes with it.
    if (this.openGoalId !== goalId) this.#closeTranscript();
    this.openGoalId = goalId;
    this.openGoalTab = tab;
    if (this.#intentListGoal !== goalId) {
      this.intentListPage = 0;
      this.intentsFinishedOpen = false;
    }
    this.#intentListGoal = goalId;
    this.goalEndOpen = false;
    this.goalEndStatus = "completed_met";
    this.goalEndReason = "";
    this.goalEndDetail = "";
    // The previous goal's intents must not be on screen under this one's heading, and the
    // same goes for its briefing — which names its own goal in its first lines.
    this.#clearIntents();
    this.#clearGoalBriefing();
    this.#clearPlanRounds();
    this.#clearGoalConversation();
    this.goalSessionId = session;
    void this.refreshGoal(goalId);
    // The Settings tab's record, and the strip's defaults version with it. Asked for before
    // the harness-backed replays below: those can hold a connection for seconds, and a
    // browser allows six per origin, so a read sent after them waits behind them.
    void this.goalSettings.loadGoal(this.viewTargetId, goalId);
    void this.goalSettings.loadBriefingCeiling();
    void this.loadGlance(goalId);
    void this.loadIntents(goalId);
    void this.loadGoalBriefing(goalId);
    void this.loadPlanRounds(goalId);
    void this.loadPlannerChannels(goalId);
    void this.yolo.load(goalId);
    // And the other agent's half of the page, for the same reason: a reloaded tab has no
    // conversation of its own, and the harness is the only other place it exists.
    void this.loadGoalConversation(goalId);
    void this.loadGoalSessions(goalId);
    // What the *process* is driving, which the rows cannot answer. Read on opening a goal
    // so a reloaded tab knows at once whether a round is in flight rather than finding out
    // when the button is refused.
    void this.loadRunningRounds();
  }

  /**
   * Confirms the open goal is one this target still holds, and falls back to its list if it
   * is not.
   *
   * Design D5's second case. {@link openGoal} is optimistic by design — it shows the row it
   * already has and lets the reads replace it — and for a click that is right, because the
   * row was on screen a moment ago so the goal exists. For a link it is not enough: a path
   * can name a goal id that is a year old, a typo, or another target's, and until something
   * asks the server nobody knows which. So the link's replay calls this after
   * {@link openGoal}, and this is the half that can say the goal is gone.
   *
   * **Optimistic first, confirmed second, and not the other way round.** Confirming before
   * opening would hold every link to a goal behind a round trip and show the goal list on
   * the way to a goal that exists, which is the common case paying for the rare one.
   * Opening first means a dead link shows a goal page with nothing in it for one round trip
   * before falling back — a flicker, in exchange for every live link being instant.
   *
   * **Why its own read rather than {@link refreshGoal}'s.** `openGoal` fires that read and
   * forgets it, and `refreshGoal` is deliberately indiscriminate about failure: it keeps
   * the row it has and says nothing, because an operator looking at a goal is not helped by
   * it vanishing when a refresh fails. Reusing it would mean reading "the goal is gone" off
   * an absent row, which is also what an unreachable server looks like — and "that goal no
   * longer exists" is not a sentence to say on a guess. This asks, and acts only on the
   * server's own `GoalNotFound`. The cost is one duplicate `GET` beside the seven reads
   * `openGoal` already fires, and only on a link rather than on a click.
   *
   * The two guards after the await are {@link refreshGoal}'s, for its reason: an answer
   * about a goal the operator has since left is dropped rather than acted on, so a slow
   * refusal cannot close a goal they opened in the meantime or leave a note about a page
   * they are no longer on.
   */
  async confirmOpenGoal(goalId: string): Promise<void> {
    const targetId = this.viewTargetId;
    if (targetId === "") return;
    const call = await this.client.goal(this.serverUrl, targetId, goalId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;

    if (call._tag === "Ok") {
      // The goal is real, and this is the answer `refreshGoal` would have placed: put it in
      // the list so the page has its row even when the list read has not come back yet.
      this.#placeGoal(call.value);
      return;
    }
    // No server answered. The link may be perfectly good, so nothing is claimed about it;
    // the goal page keeps saying it has no row, which is what is true.
    if (call._tag === "Unreachable") return;
    if (call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    if (call.error._tag === "TargetNotFound") {
      // The link named a goal on a target that has gone. One sentence about the target, not
      // two about both halves of the path, and it is the same one a stale rail row gets.
      await this.#targetIsGone(targetId);
      return;
    }
    if (call.error._tag !== "GoalNotFound") return;
    // The goal list, which is one level out and the nearest place that does exist: the rail
    // is already on Goals, so closing the goal *is* the fallback.
    this.closeGoal();
    this.arrivalNote = goalGoneNote(goalId);
  }

  /**
   * Reads the open target's agent sessions.
   *
   * `loadScope`'s discipline: another target's sessions are dropped before the read goes out
   * and a late answer for a target we have left is ignored. A failed read keeps nothing from
   * the last one, because unlike the importer's index this list *is* the answer to "what is
   * running", and a stale one would be a wrong answer rather than a stale pointer.
   */
  async loadAgentSessions(
    id: string,
    options: { readonly titles?: boolean } = {},
  ) {
    if (this.viewTargetId !== id) return;
    if (this.agentSessionsTargetId !== id) {
      this.agentSessions = [];
      this.agentSessionsWorkersOmitted = 0;
      this.agentSessionsPage = undefined;
      this.agentSessionsQuery = DEFAULT_AGENT_QUERY;
      this.#agentTitles = new Map();
      this.agentSessionsTargetId = id;
    }
    this.agentSessionsState = "loading";
    this.agentSessionsDetail = "";
    const titles = options.titles ?? true;
    const query = this.agentSessionsQuery;
    const read = ++this.#agentSessionsRead;
    const counted = ++this.#agentCountsAsked;

    const call = await this.client.agentSessions(this.serverUrl, id, {
      tab: query.tab,
      needsYou: query.needsYou,
      agent: query.agent,
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
      // Hide checks (findings loop F4): off shows the triager's sessions among the rest.
      checks: !query.hideChecks,
      timeZone: browserTimeZone(),
      titles,
    });
    if (this.viewTargetId !== id || read !== this.#agentSessionsRead) return;

    if (call._tag === "Unreachable") {
      this.agentSessionsState = "failed";
      this.agentSessionsDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.agentSessionsState = "failed";
      this.agentSessionsDetail = this.#refusalText(
        call.error,
        "This target's agent sessions could not be read.",
      );
      return;
    }
    const { sessions, ...page } = call.value;
    // A refresh asked for no titles: the rows keep the ones the last full read found.
    for (const row of sessions) {
      if (titles && row.title !== null)
        this.#agentTitles.set(row.key, row.title);
      if (titles && row.title === null) this.#agentTitles.delete(row.key);
    }
    this.agentSessions = titles
      ? sessions
      : sessions.map((row) =>
          row.title === null && this.#agentTitles.has(row.key)
            ? { ...row, title: this.#agentTitles.get(row.key) ?? null }
            : row,
        );
    this.agentSessionsPage = page;
    // The server clamps a page past the end; the query follows, so Next is not offered.
    if (page.page !== query.page) {
      this.agentSessionsQuery = { ...query, page: page.page };
    }
    this.agentSessionsWorkersOmitted = page.workersOmitted;
    this.#applyAgentCounts(id, counted, page.counts);
    this.agentSessionsState = "ready";
  }

  /**
   * Changes what the Agent sessions page asks for and reads it again (A7 U8b). Any change
   * but the page itself goes back to page 1: a filter that narrows the list leaves page 4
   * meaning nothing.
   */
  setAgentSessionsQuery(patch: Partial<AgentSessionsQueryState>) {
    const next = { ...this.agentSessionsQuery, ...patch };
    this.agentSessionsQuery =
      patch.page === undefined ? { ...next, page: 1 } : next;
    void this.loadAgentSessions(this.viewTargetId);
  }

  /**
   * Reads the open target's Agent sessions counts for the rail only (A7 E6), off the page:
   * one row asked for, no titles.
   */
  async loadAgentSessionCounts(id: string) {
    if (this.viewTargetId !== id) return;
    const counted = ++this.#agentCountsAsked;
    const call = await this.client.agentSessions(this.serverUrl, id, {
      tab: "active",
      timeZone: browserTimeZone(),
    });
    if (this.viewTargetId !== id || call._tag !== "Ok") return;
    this.#applyAgentCounts(id, counted, call.value.counts);
  }

  /** Takes one read's counts for the rail, unless a read asked for later has landed first. */
  #applyAgentCounts(
    id: string,
    counted: number,
    counts: { readonly active: number; readonly needsYou: number },
  ) {
    // Another target's counts are not older news about this one.
    if (
      counted < this.#agentCountsApplied &&
      this.agentSessionCounts?.targetId === id
    ) {
      return;
    }
    this.#agentCountsApplied = counted;
    this.agentSessionCounts = {
      targetId: id,
      active: counts.active,
      needsYou: counts.needsYou,
    };
  }

  /**
   * This tab did something that changes a session's liveness — opened one, sent to one,
   * stopped or ended one (A7 U8b review): read the list, or the rail's counts, now. Not
   * throttled like {@link #agentSessionsStale}: it is one read per click, and the rail
   * said "2" for twelve seconds after a stop because nothing else prompted one.
   *
   * V2(chat): another tab learns of a session ended or opened while idle only at its next
   * read — a turn's end reaches every tab (`LiveTurnEnded`), but a change of liveness with
   * no turn in it (ending an idle importer session, a goal conversation let go) publishes
   * nothing. Proper V2: a liveness frame from the registries that hold sessions.
   */
  #agentSessionsMoved(targetId: string) {
    if (this.viewTargetId !== targetId || this.screen !== "target") return;
    if (this.navItem === "agent-sessions") {
      void this.loadAgentSessions(targetId, { titles: false });
    } else {
      void this.loadAgentSessionCounts(targetId);
    }
  }

  /**
   * A session on this target narrated something (A7 U8b): the Agent sessions page's second
   * lines and the rail's count may have moved. Read again once the frames have settled for
   * {@link AGENT_SESSIONS_REFRESH_MS} — the list while the operator is on it, the counts
   * otherwise — and never more often: a turn narrates many frames a second. No harness is
   * asked: the server answers from its rows and its narration summaries.
   */
  #agentSessionsStale(targetId: string) {
    if (this.#agentSessionsRefresh !== undefined) return;
    this.#agentSessionsRefresh = this.countdown.after(
      AGENT_SESSIONS_REFRESH_MS,
      () => {
        this.#agentSessionsRefresh = undefined;
        if (this.viewTargetId !== targetId || this.screen !== "target") return;
        if (this.navItem === "agent-sessions") {
          void this.loadAgentSessions(targetId, { titles: false });
        } else {
          void this.loadAgentSessionCounts(targetId);
        }
      },
    );
  }

  /**
   * Opens the importer on one session, by id alone. `false` when it could not, with
   * {@link arrivalNote} saying so and the rail on the target's Agent sessions list.
   *
   * **This is what a link to a chat needs**, and the reason it exists rather than the two
   * calls it looks like. `openImporter(sessionId)` selects a session only if the importer's
   * own index already holds it, and silently opens the page on a fresh empty one if it does
   * not — which on a cold load is always, because the index arrives a round trip after the
   * Assets section is entered. So the index is read first when it does not hold the session,
   * and a session that is still not there is refused rather than landing on the wrong
   * conversation.
   *
   * Both ways to a chat come through here: the row on the Agent sessions list, which is an
   * `<a href>` whose click applies the place, and `place.ts`'s replay of that same path on a
   * cold load. One method, so a link followed in two ways cannot behave two ways.
   */
  async openImporterSession(sessionId: string): Promise<boolean> {
    const targetId = this.viewTargetId;
    if (targetId === "") return false;
    const held = () =>
      this.importerIndexTargetId === targetId &&
      this.importerIndex.some((view) => view.sessionId === sessionId);
    if (!held()) await this.loadImporterSessions(targetId);
    if (this.viewTargetId !== targetId) return false;
    if (!held()) {
      /*
       * Design D5's third case, and the one it calls likeliest: a harness can let a session
       * go while something else still remembers it. The sentence was already right before
       * this slice and was written to `agentSessionsNote`, the Agent sessions list's own
       * banner — so an operator who clicked a row there read it, and an operator who opened
       * the same link in a second tab was told nothing at all. It goes to
       * {@link arrivalNote} now, which the shell renders above whatever screen the arrival
       * reached.
       *
       * **The fallback is the Agent sessions list, which is not the nearest page in the
       * path.** `/t/<id>/assets` is; `parsePath` sends a chat path with no session there,
       * and the Scope page is what the Auto-load page sits on. But it has nothing to say
       * about conversations, and the question this link asked was which conversations this
       * target has. The Agent sessions list is the page that answers it, so that is the
       * nearest place that exists *in the sense D5 means* — somewhere the operator can
       * carry on from rather than merely a page that renders.
       *
       * It is also the one fallback that is usually no move at all: a click on a stale row
       * comes from this list, so the rail does not change, the address bar does not change,
       * and the only difference the operator sees is the sentence. The cold arrival is the
       * case that moves.
       *
       * One honest cost of landing here: the row may still be in the list. The server
       * unions the harness's sessions and the importer's index is a different reader of the
       * same world, so the session this note is about can still be on screen underneath it.
       * That is the staleness the note names, and seeing which row it is beats not seeing
       * it.
       */
      this.toSection("agent-sessions");
      this.arrivalNote = chatGoneNote();
      return false;
    }
    this.toSection("assets");
    this.openImporter(sessionId);
    return true;
  }

  /*
   * `openGoalConversation(goalId)` was here: the goal half of the same stopgap, which went
   * to Goals and opened the goal because a row could not be a link. A goal's conversation is
   * on its own page and that page has an address — `/t/<targetId>/goals/<goalId>` — so the
   * row carries it and `applyPlace` is what opens it, by the two calls this method wrapped.
   * Deleted rather than kept as an alias: a second way to reach a place is a second place for
   * the two to drift apart.
   */

  closeGoal() {
    this.openGoalId = "";
    this.openGoalTab = DEFAULT_GOAL_TAB;
    this.goalSettings.clearGoal();
    this.goalEndOpen = false;
    this.goalEndDetail = "";
    this.#clearIntents();
    this.#clearGoalBriefing();
    this.#clearPlanRounds();
    this.#clearGoalConversation();
  }

  /** Replaces one goal in the list with the server's current answer about it. */
  async refreshGoal(goalId: string) {
    const targetId = this.viewTargetId;
    const call = await this.client.goal(this.serverUrl, targetId, goalId);
    if (this.viewTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.#placeGoal(call.value);
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
    }
    // Any other failure leaves the row already on screen: it was true when it was read,
    // and an operator looking at a goal is not helped by it vanishing because a refresh
    // failed. The next action says what is wrong.
  }

  /** Puts a goal into the list in place, or at the top if the list has not got it. */
  #placeGoal(goal: GoalView) {
    this.goals = this.goals.some((entry) => entry.goalId === goal.goalId)
      ? this.goals.map((entry) => (entry.goalId === goal.goalId ? goal : entry))
      : [goal, ...this.goals];
  }

  openGoalDialog(from: GoalSettingsSource = "defaults") {
    this.goalSettingsFrom = from;
    // Read again on every opening: the dialog says which defaults version the goal copies,
    // and another tab (or Save as defaults) may have saved a newer one since.
    if (this.viewTargetId !== "") {
      void this.goalSettings.loadDefaults(this.viewTargetId);
    }
    this.goalDialogOpen = true;
    this.goalTitle = "";
    // How it ends (round goaldef): ticked by default, no criteria.
    this.goalEndsOnFinding = true;
    this.goalPositiveCriterion = "";
    this.goalNegativeCriterion = "";
    this.goalCreateDetail = "";
  }

  closeGoalDialog() {
    if (this.goalCreating) return;
    this.goalDialogOpen = false;
  }

  /**
   * Creates a goal from the dialog.
   *
   * The objective is required and checked here only to save a round trip and say it in the
   * dialog's own words; the server refuses an empty one too, and that is the check that
   * counts. Neither an id nor an operation id is sent — the server mints both.
   */
  async createGoal() {
    const targetId = this.viewTargetId;
    const title = this.goalTitle.trim();
    if (targetId === "" || this.goalCreating) return;
    if (title === "") {
      this.goalCreateDetail =
        "A goal needs its title: two or three sentences saying what to establish.";
      return;
    }
    this.goalCreating = true;
    this.goalCreateDetail = "";
    try {
      const positiveCriterion = this.goalPositiveCriterion.trim();
      const negativeCriterion = this.goalNegativeCriterion.trim();
      const call = await this.client.createGoal(this.serverUrl, targetId, {
        title,
        settingsFrom: this.goalSettingsFrom,
        endsOnFinding: this.goalEndsOnFinding,
        // A blank criterion is none: it is not sent.
        ...(positiveCriterion === "" ? {} : { positiveCriterion }),
        ...(negativeCriterion === "" ? {} : { negativeCriterion }),
      });
      if (this.viewTargetId !== targetId) return;
      if (call._tag === "Unreachable") {
        this.goalCreateDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.goalCreateDetail = this.#refusalText(
          call.error,
          "That goal was refused.",
        );
        return;
      }
      // The server's answer goes straight into the list, so the new row is on screen on
      // the tick the dialog closes; the list is only re-read when something else may have
      // changed it.
      this.goalsTargetId = targetId;
      this.#placeGoal(call.value);
      this.goalsState = "ready";
      this.goalDialogOpen = false;
      // The header's counts moved: creating a goal wrote an event, and the transcript
      // below shows that record while a stale header would still say there are none. A
      // refresh and not a navigation, like `startRun`'s — it is not awaited, so the
      // dialog's button is released as soon as the list has the row.
      void this.refreshTarget(targetId);
    } finally {
      this.goalCreating = false;
    }
  }

  /** Shows another tab of the open goal. The URL follows, one history entry per tab. */
  showGoalTab(tab: GoalTab) {
    if (this.openGoalId === "") return;
    // A tab of the goal leaves its attempt page (bug-forge C3, A12): the Intents tab too.
    this.#closeTranscript();
    this.closeIntentDialog();
    // And an intent's own page (A20): the table comes back on the row it was opened from.
    if (tab === "intents" && this.intentPageId !== "")
      this.intentShown = {
        intentId: this.intentPageId,
        left: true,
        at: Date.now(),
      };
    this.intentPageId = "";
    this.openGoalTab = tab;
  }

  /** Whether an intent's own page is on screen (A20), under its goal on the Intents tab. */
  get intentPageOpen(): boolean {
    return (
      this.navItem === "goals" &&
      this.openGoalId !== "" &&
      this.openGoalTab === "intents" &&
      this.transcriptAttemptId === "" &&
      this.intentPageId !== ""
    );
  }

  /**
   * Opens one of the open goal's intents on its own page (A20); from one of its attempts'
   * transcripts, with that attempt unfolded and in view.
   */
  openIntentPage(intentId: string, attemptId?: string) {
    if (this.openGoalId === "") return;
    this.#closeTranscript();
    this.closeIntentDialog();
    this.openGoalTab = "intents";
    this.intentPageId = intentId;
    this.intentShown = null;
    if (attemptId !== undefined)
      this.attemptFocus = { intentId, attemptId, at: Date.now() };
  }

  /**
   * The title bar's Intents crumb, from an intent's page or an attempt's: the tab as it was
   * left — filter, search, page, the row unfolded — with focus on the intent's row.
   */
  backToIntents() {
    const intentId = this.transcriptIntentId || this.intentPageId;
    this.showGoalTab("intents");
    if (intentId !== "")
      this.intentShown = { intentId, left: true, at: Date.now() };
  }

  /**
   * Whether an attempt's page is on screen (bug-forge C3, A12 W1): it lives under its goal,
   * on the Intents tab, with the goal's frame around it.
   */
  get attemptPageOpen(): boolean {
    return (
      this.navItem === "goals" &&
      this.openGoalId !== "" &&
      this.openGoalTab === "intents" &&
      this.transcriptAttemptId !== ""
    );
  }

  /**
   * The intent the open attempt page's attempt ran under, once it is known: from the
   * transcript's answer, else from the goal's intents. `""` until then.
   */
  get transcriptIntentId(): string {
    const id = this.transcriptAttemptId;
    if (id === "") return "";
    if (this.transcript !== undefined && this.transcript.attemptId === id)
      return this.transcript.intentId;
    return (
      this.intents.find((intent) =>
        intent.attemptList.some((attempt) => attempt.attemptId === id),
      )?.intentId ?? ""
    );
  }

  /**
   * Moves the open goal-agent session onto another model of its harness (bug-forge C2 fix 1,
   * A9 H2's composer pill), on the server's `switchGoalModel` route: one call with the model
   * and its options together. The harness is the session's for good.
   *
   * A live session takes it from its next model call, a dormant one has its record changed
   * for the next message to reopen on; either way the pill reads back the server's answer,
   * and the line under the box says which happened (`switchedNotice`). A refusal opens the
   * error dialog with the server's sentence and the sessions are read again, so the pill is
   * the server's record, not this tab's guess.
   */
  async switchGoalModel(
    model: string,
    modelOptions: readonly ModelOptionSelection[] | undefined,
  ): Promise<boolean> {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    const session = this.goalChatSession;
    const view = this.goalChatSessionView;
    if (targetId === "" || goalId === "" || session === undefined) return false;
    if (view === undefined || view.harnessInstanceId === null) return false;
    if (this.goalModelSwitching !== undefined) return false;
    this.goalModelSwitching = session;
    if (this.goalModelFailure?.session === session)
      this.goalModelFailure = undefined;
    if (this.goalModelNotice?.session === session)
      this.goalModelNotice = undefined;
    try {
      const call = await this.client.switchGoalModel(
        this.serverUrl,
        targetId,
        goalId,
        session,
        {
          model,
          ...(modelOptions === undefined ? {} : { modelOptions }),
        },
      );
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId)
        return false;
      if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return false;
      }
      if (call._tag !== "Ok") {
        this.goalModelFailure = {
          session,
          notice: {
            title: "Model not switched",
            sentence:
              call._tag === "Unreachable"
                ? "No server answered at this address."
                : this.#refusalText(
                    call.error as object,
                    "The server refused the switch.",
                  ),
          },
        };
        void this.loadGoalSessions(goalId);
        return false;
      }
      const switched = call.value;
      const instanceId = switched.harnessInstanceId;
      /*
       * Whether a turn is running (bug-forge C2 fix 2, L2): the session's own state, which
       * the list reads on every send and every turn's end, or a message of this tab's the
       * agent has not started on yet. `goalAwaiting` alone is false from the turn's first
       * word, so a switch made while the agent worked was told "your next message runs on
       * it" with the step it was on still running on the old model.
       */
      const working =
        this.goalAwaiting || this.goalChatSessionView?.state === "running";
      const said = {
        switched,
        previous: view.model ?? "",
        working,
        agent: "goal agent",
        name: (each: string) =>
          modelNameIn(this.harnesses, { instanceId }, each),
        descriptors: (each: string) =>
          modelDescriptorsIn(this.harnesses, { instanceId }, each),
      };
      this.goalModelNotice = {
        session,
        text: switchedNotice(said),
        ...(working
          ? { onceIdle: switchedNotice({ ...said, turnEnded: true }) }
          : {}),
      };
      this.goalSessions = this.goalSessions.map((each) =>
        each.goalSessionId === session
          ? {
              ...each,
              harnessInstanceId: instanceId,
              model: switched.model,
              modelOptions: [...switched.modelOptions],
            }
          : each,
      );
      return true;
    } finally {
      if (this.goalModelSwitching === session)
        this.goalModelSwitching = undefined;
    }
  }

  /**
   * A goal-agent session's turn ended (bug-forge C2 fix 2, L2): the model switch's line
   * under its box moves on. Once a message sent after the switch has run, the line has said
   * what it was for and goes; before that, a line about a step still running is said in the
   * past tense, as the importer's is.
   */
  #goalModelNoticeTurnEnded(frame: {
    readonly goalId: string | null;
    readonly goalSessionId?: string | null | undefined;
  }) {
    const notice = this.goalModelNotice;
    if (notice === undefined || frame.goalId === null) return;
    if ((frame.goalSessionId ?? frame.goalId) !== notice.session) return;
    if (notice.sent === true) {
      this.goalModelNotice = undefined;
      return;
    }
    if (notice.onceIdle !== undefined)
      this.goalModelNotice = { session: notice.session, text: notice.onceIdle };
  }

  /** Puts away the open session's refused switch. */
  dismissGoalModelFailure() {
    this.goalModelFailure = undefined;
  }

  /** Reads the open goal's goal-agent sessions for the picker (slice 6a, A9 H2b). */
  async loadGoalSessions(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    const call = await this.client.goalSessions(
      this.serverUrl,
      targetId,
      goalId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Ok") {
      this.goalSessions = call.value.sessions;
      this.goalSessionsGoalId = goalId;
      this.goalSessionsDetail = "";
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    this.goalSessionsDetail =
      call._tag === "Unreachable"
        ? "No server answered at this address, so this goal's sessions could not be listed."
        : this.#refusalText(
            call.error,
            "This goal's sessions could not be listed.",
          );
  }

  /**
   * Opens one of the goal's sessions in the Chat tab (H2b). The session left is not ended:
   * it keeps its harness session and its credential, and a message to it later carries it on.
   */
  openGoalSession(goalSessionId: string) {
    const goalId = this.openGoalId;
    if (goalId === "") return;
    if (!this.goalNewSession && this.goalChatSession === goalSessionId) {
      this.goalSessionId = goalSessionId;
      return;
    }
    this.#clearGoalChat();
    this.goalNewSession = false;
    this.goalSessionId = goalSessionId;
    this.goalSessionEndDetail = "";
    void this.loadGoalConversation(goalId);
  }

  /**
   * New session (H2b): an empty chat whose first message opens a fresh goal-agent session on
   * the goal's goal-agent pill. The goal's other sessions are not touched.
   */
  startNewGoalSession() {
    if (this.openGoalId === "") return;
    this.#clearGoalChat();
    this.goalSessionId = undefined;
    this.goalNewSession = true;
    this.goalSessionEndDetail = "";
    this.goalConversationGoalId = this.openGoalId;
    this.goalConversationState = "ready";
  }

  /**
   * Ends one goal-agent session from the picker (slice 6a): the server revokes its
   * credential and ends its harness session; critical actions it had waiting are withdrawn.
   */
  async endGoalSession(goalSessionId: string) {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.goalSessionEnding !== "")
      return;
    this.goalSessionEnding = goalSessionId;
    this.goalSessionEndDetail = "";
    const call = await this.client.endGoalSession(
      this.serverUrl,
      targetId,
      goalId,
      goalSessionId,
    );
    this.goalSessionEnding = "";
    this.#agentSessionsMoved(targetId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Ok") {
      void this.loadGoalSessions(goalId);
      void this.refreshGoal(goalId);
      if (this.goalChatSession === goalSessionId) {
        this.goalQuestion = undefined;
        void this.loadGoalConversation(goalId);
      }
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    this.goalSessionEndDetail =
      call._tag === "Unreachable"
        ? "No server answered at this address, so the session was not ended."
        : this.#refusalText(call.error, "The session was not ended.");
  }

  /** Shows one planner note on Overview (goal-loop slice 4b): its entry is scrolled to. */
  showPlannerNote(number: number) {
    if (this.openGoalId === "") return;
    this.plannerNoteShown = number;
    this.openGoalTab = "overview";
  }

  /**
   * Opens Target settings on one of its pages (A10): the sidenav footer's Settings button,
   * the Goals list's Defaults button, a goal Settings tab's "goal defaults" link and an agent
   * picker's Agent definitions…. Quotas arrives with its feature (goal-loop slice 7).
   */
  openTargetSettings(page: TargetSettingsPage = "goal-defaults") {
    this.toSection("settings");
    this.targetSettingsPage = page;
    this.openAgentName = "";
    this.openBriefMoment = "";
    const targetId = this.viewTargetId;
    // The briefing ceiling is shown on Goal defaults (T5).
    void this.goalSettings.loadBriefingCeiling();
    if (page === "goal-defaults") {
      void this.goalSettings.loadDefaults(targetId);
      return;
    }
    if (page === "briefs") {
      void this.briefFolder.load(targetId);
      return;
    }
    void this.agentFolder.load(targetId);
  }

  /**
   * Opens one brief read-only on Target settings › Briefs (A10 B4), or the list with `""`.
   * Its view is read from the server each time it opens.
   */
  openBrief(moment: string) {
    if (this.navItem !== "settings" || this.targetSettingsPage !== "briefs")
      this.openTargetSettings("briefs");
    this.openBriefMoment = moment;
    if (moment !== "")
      void this.briefFolder.loadDetail(this.viewTargetId, moment);
  }

  /** A brief's path on the open target (A10 B4). */
  briefHref(moment: string): string {
    return pathOf({
      kind: "targetSettings",
      targetId: this.viewTargetId,
      page: "briefs",
      brief: moment,
    });
  }

  /**
   * Opens one definition read-only on Target settings › Agents (A10 T5), or the list with
   * `""`. Its view is read from the server each time it opens.
   */
  openAgent(name: string) {
    if (this.navItem !== "settings" || this.targetSettingsPage !== "agents")
      this.openTargetSettings("agents");
    this.openAgentName = name;
    if (name !== "") void this.agentFolder.loadDetail(this.viewTargetId, name);
  }

  /** A definition's path on the open target (A10 T5). */
  agentHref(name: string): string {
    return pathOf({
      kind: "targetSettings",
      targetId: this.viewTargetId,
      page: "agents",
      agent: name,
    });
  }

  /**
   * An agent picker's menu asked for Agent definitions… (goal port slice F): Target
   * settings › Agents, where the target's agent definitions folder is.
   */
  definitionAction(action: DefinitionAction) {
    if (action.kind === "settings") this.openTargetSettings("agents");
  }

  /** Target settings' path on the open target, for links that also have an `href`. */
  targetSettingsHref(page: TargetSettingsPage = "goal-defaults"): string {
    return pathOf({
      kind: "targetSettings",
      targetId: this.viewTargetId,
      page,
    });
  }

  /**
   * Pauses or resumes a goal from its row or its page. Paused: no new planner rounds and no
   * new attempts start; Resume clears that. The server's answer replaces the row.
   */
  async pauseGoal(goalId: string, paused: boolean) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.goalPausing.includes(goalId)) return;
    this.goalPausing = [...this.goalPausing, goalId];
    this.goalPauseDetail = "";
    // A goal that has never run is started, not resumed (bug-forge A fix 1, L1).
    const known = this.goals.find((goal) => goal.goalId === goalId);
    const starting = !paused && known !== undefined && goalNeverStarted(known);
    const verb = paused ? "pause" : starting ? "start" : "resume";
    try {
      const call = await this.client.pauseGoal(
        this.serverUrl,
        targetId,
        goalId,
        { paused },
      );
      if (this.viewTargetId !== targetId) return;
      if (call._tag === "Unreachable") {
        this.goalPauseDetail = "No server answered at this address.";
        this.#rowActionFailed(goalId, verb, this.goalPauseDetail);
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.goalPauseDetail = this.#refusalText(
          call.error,
          paused
            ? "That goal could not be paused."
            : starting
              ? "That goal could not be started."
              : "That goal could not be resumed.",
        );
        this.#rowActionFailed(goalId, verb, this.goalPauseDetail);
        await this.refreshGoal(goalId);
        return;
      }
      this.#placeGoal(call.value);
      this.goalRowActionDetail = "";
      void this.refreshTarget(targetId);
    } finally {
      this.goalPausing = this.goalPausing.filter((each) => each !== goalId);
    }
  }

  /**
   * YOLO mode's Prepare in chat (round yolo1): the goal chat, with the message that asks its
   * agent to prepare the goal in the box, for the operator to change and send. What was being
   * written stays, under it.
   */
  prepareYolo(): void {
    this.yolo.closeDialog();
    const draft = this.goalMessage.trim();
    if (!draft.includes(PREPARE_YOLO_MESSAGE))
      this.goalMessage =
        draft === ""
          ? PREPARE_YOLO_MESSAGE
          : `${PREPARE_YOLO_MESSAGE}\n\n${draft}`;
    this.showGoalTab("chat");
  }

  /**
   * Pins a goal to the top of the list, or unpins it. The server's answer replaces the row,
   * so the list re-sorts on the tick it lands; a refusal leaves the row as it was.
   */
  async pinGoal(goalId: string, pinned: boolean) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.goalPinning.includes(goalId)) return;
    this.goalPinning = [...this.goalPinning, goalId];
    const verb = pinned ? "pin" : "unpin";
    try {
      const call = await this.client.pinGoal(this.serverUrl, targetId, goalId, {
        pinned,
      });
      if (this.viewTargetId !== targetId) return;
      if (call._tag === "Unreachable") {
        this.#rowActionFailed(
          goalId,
          verb,
          "No server answered at this address.",
        );
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.#rowActionFailed(
          goalId,
          verb,
          this.#refusalText(call.error, `That goal could not be ${verb}ned.`),
        );
        return;
      }
      this.#placeGoal(call.value);
      this.goalRowActionDetail = "";
    } finally {
      this.goalPinning = this.goalPinning.filter((each) => each !== goalId);
    }
  }

  /** Says which goal a row action failed on, and why, on the Goals list's status line. */
  #rowActionFailed(goalId: string, verb: string, why: string) {
    const title =
      this.goals.find((goal) => goal.goalId === goalId)?.title ?? goalId;
    const short = title.length > 60 ? `${title.slice(0, 59)}…` : title;
    this.goalRowActionDetail = `Could not ${verb} “${short}”: ${why}`;
  }

  openGoalEnd() {
    this.goalEndOpen = true;
    this.goalEndStatus = "completed_met";
    this.goalEndReason = "";
    this.goalEndDetail = "";
  }

  cancelGoalEnd() {
    if (this.goalEnding) return;
    this.goalEndOpen = false;
    this.goalEndDetail = "";
  }

  /**
   * Ends the open goal as met or abandoned.
   *
   * It records that the goal is over and nothing more: a run already going under it is not
   * stopped, and the screen says so before the operator commits. When another tab got
   * there first, the refusal names what ended the goal and the row is re-read, so the
   * page then shows the ending that stands instead of a control that no longer applies.
   */
  async endGoal() {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.goalEnding) return;
    this.goalEnding = true;
    this.goalEndDetail = "";
    try {
      const call = await this.client.endGoal(this.serverUrl, targetId, goalId, {
        status: this.goalEndStatus,
        reason: this.goalEndReason.trim(),
      });
      // A goal's end ends its conversation's row (A7 U8b review).
      this.#agentSessionsMoved(targetId);
      if (this.viewTargetId !== targetId) return;
      if (call._tag === "Unreachable") {
        this.goalEndDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.goalEndDetail = this.#refusalText(
          call.error,
          "That goal could not be ended.",
        );
        if (call.error._tag === "GoalRefused") {
          // Already ended elsewhere: show the ending that stands.
          this.goalEndOpen = false;
          await this.refreshGoal(goalId);
        }
        return;
      }
      this.#placeGoal(call.value);
      this.goalEndOpen = false;
      this.goalEndReason = "";
      // Ending writes an event too, for the reason `createGoal` refreshes.
      void this.refreshTarget(targetId);
    } finally {
      this.goalEnding = false;
    }
  }

  /* ── Planner rounds ──────────────────────────────────────────────────────── */

  /**
   * Reads the open goal's planner rounds into {@link planRounds}.
   *
   * **It reads. It does not navigate**, like {@link loadIntents}: it asks about the goal
   * the view already names, and an answer for a goal or target the operator has since left
   * is dropped. The list is kept while it reloads *if it is this goal's*, so a refresh
   * after a round settles does not blank what is on screen.
   *
   * **It reads on until it has the open round** (round plannerdrop): a link may name one
   * older than the newest page, and a new round pushes the page's oldest off it. An answer
   * to a read older than the list on screen is dropped, so a round just placed by Plan next
   * does not vanish and come back.
   */
  async loadPlanRounds(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    if (this.planRoundsGoalId !== goalId) {
      this.planRounds = [];
      this.planLoopRefusal = undefined;
      this.planRoundsGoalId = goalId;
      this.planRoundsLimit = PLAN_ROUNDS_PAGE;
      this.planRoundsTotal = 0;
      this.planRoundsDetail = "";
    }
    this.planRoundsState = "loading";
    this.#planRoundsRead += 1;
    const read = this.#planRoundsRead;

    let call: Awaited<ReturnType<ServerClient["goalRounds"]>>;
    for (;;) {
      const limit = this.planRoundsLimit;
      call = await this.client.goalRounds(
        this.serverUrl,
        targetId,
        goalId,
        limit,
      );
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (read < this.#planRoundsShown) return;
      if (
        call._tag !== "Ok" ||
        this.openRoundId === "" ||
        call.value.rounds.length < limit ||
        call.value.rounds.length >= (call.value.total ?? 0) ||
        call.value.rounds.some((round) => round.roundId === this.openRoundId)
      )
        break;
      this.planRoundsLimit = Math.max(
        this.planRoundsLimit,
        limit + PLAN_ROUNDS_PAGE,
      );
    }
    this.#planRoundsShown = read;

    if (call._tag === "Unreachable") {
      this.planRoundsState = "failed";
      this.planRoundsDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.planRoundsState = "failed";
      this.planRoundsDetail = this.#refusalText(
        call.error,
        "This goal's planner rounds could not be read.",
      );
      return;
    }
    // A round started since Plan next was refused: the refusal is no longer about anything.
    if (call.value.rounds[0]?.roundId !== this.planRounds[0]?.roundId)
      this.#clearPlanRefusal();
    this.planRounds = call.value.rounds.map((round) => ({ ...round }));
    this.planRoundsDetail = "";
    this.planRoundsTotal = call.value.total ?? call.value.rounds.length;
    this.planLoopRefusal =
      call.value.loopRefusal === undefined
        ? undefined
        : {
            at: call.value.loopRefusal.at,
            detail: call.value.loopRefusal.detail,
          };
    this.planRoundsState = "ready";
  }

  /** One more page of older rounds on the Planner tab (goal port G2, G1 review L4). */
  showOlderRounds(): Promise<void> {
    this.planRoundsLimit += PLAN_ROUNDS_PAGE;
    return this.loadPlanRounds(this.openGoalId);
  }

  /**
   * Opens one of the open goal's rounds on its Planner tab (round plannerdrop). One the list
   * does not hold — a link's, or an entry Back returned to — is read for.
   */
  openRound(roundId: string) {
    if (this.openRoundId === roundId) return;
    this.openRoundId = roundId;
    if (
      this.planRoundsGoalId === this.openGoalId &&
      this.planRoundsTotal > this.planRounds.length &&
      !this.planRounds.some((round) => round.roundId === roundId)
    )
      void this.loadPlanRounds(this.openGoalId);
  }

  #clearPlanRefusal() {
    this.planDetail = "";
    this.planRefusalSize = undefined;
    this.planRefusalCeiling = undefined;
  }

  /**
   * Reads what the server is supervising right now into {@link runningRounds}.
   *
   * Process-wide and not goal-scoped, so there is nothing to drop an answer against and no
   * failure to render: a read that did not land leaves the last answer, and the control
   * falls back to the server's own refusal if it was wrong. The alternative — a banner
   * saying the round list could not be read — would be a second place to report a
   * connectivity problem the rest of the page already reports.
   */
  async loadRunningRounds() {
    const call = await this.client.rounds(this.serverUrl);
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    if (call._tag !== "Ok") return;
    this.runningRounds = call.value.map((round) => ({ ...round }));
  }

  /**
   * Opens a planner round on the open goal.
   *
   * It sends no body: the round's directory, its harness and its prompt
   * are all the server's. It returns as soon as the round is prompted, so the button is
   * released long before the round finishes — what happens after that shows up in
   * {@link planRounds} and, from slice 8, in the round's own view.
   *
   * The two refusals that are not generic are handled by name. `GoalBriefingRefused`
   * carries the briefing's size and the ceiling, which the control prints: the round
   * started nothing, so the honest message names both numbers rather than saying the
   * planner failed. `GoalRefused`-shaped cases arrive inside `PlanRefused` with the
   * server's sentence, which is written for an operator and is shown as written.
   */
  async plan() {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.planStarting) return;
    this.planStarting = true;
    this.planDetail = "";
    this.planRefusalSize = undefined;
    this.planRefusalCeiling = undefined;
    try {
      const call = await this.client.plan(this.serverUrl, targetId, goalId);
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (call._tag === "Unreachable") {
        this.planDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        if (call.error._tag === "GoalBriefingRefused") {
          this.planRefusalSize = call.error.sizeChars;
          this.planRefusalCeiling = call.error.maxChars;
        }
        this.planDetail = this.#refusalText(
          call.error,
          "No planner round was opened.",
        );
        // A refusal can mean the world moved: a goal ended in another tab, or a round
        // already running. Re-reading both says which, and replaces a control that no
        // longer applies with the state that does.
        void this.loadRunningRounds();
        void this.refreshGoal(goalId);
        return;
      }
      // The round the server just started, placed at once rather than after a round trip,
      // the way `startRun` puts its own answer straight into `runs`. Both halves: the row
      // list so the round appears, and `runningRounds` so the control switches to the
      // in-flight state on the same tick — the button is disabled on what this *process* is
      // driving, and waiting for a read to say so would leave it pressable for a round that
      // has already started. The reads below then replace both with the server's answer.
      this.#placePlanRound(call.value);
      void this.loadRunningRounds();
      void this.loadPlanRounds(goalId);
    } finally {
      this.planStarting = false;
    }
  }

  /**
   * Puts a just-started round at the head of {@link planRounds} and into
   * {@link runningRounds}.
   *
   * **It builds a `PlanRoundView` from a `PlanRoundStarted`, which is a widening and not a
   * guess.** Every field it fills is one the server has just told us or one that is true of
   * a round by definition at the instant it starts: `status: "running"`, no disposition and
   * no rationale (nothing has concluded), `intentsAdded: 0` (the round has not written),
   * and `endedAt: null`. Nothing is invented and nothing is carried over from a previous
   * round. The re-read that follows replaces it either way, so the only thing this buys is
   * the tick between the answer and the read — which is the tick the button is live in.
   *
   * Guarded on the goal, like {@link #placeGoal}'s callers: a round must not be placed into
   * a list the view has since re-pointed at another goal.
   */
  #placePlanRound(started: PlanRoundStarted) {
    if (this.openGoalId !== started.goalId) return;
    const placed: PlanRoundView = {
      roundId: started.roundId,
      goalId: started.goalId,
      targetId: started.targetId,
      status: "running",
      disposition: null,
      dispositionRationale: null,
      budget: started.budget,
      intentsAdded: 0,
      harnessSessionId: started.harnessSessionId,
      instanceId: started.instanceId,
      providerId: started.providerId,
      modelId: started.modelId,
      startedAtSequence: started.startedAtSequence,
      startedAt: started.startedAt,
      endedAt: null,
      // Its number and stages arrive with the re-read that follows.
      number: (this.planRounds[0]?.number ?? 0) + 1,
      stages: [],
      closed: 0,
      nothingNew: null,
      nothingNewStreak: 0,
      nothingNewInFlight: false,
      notChecked: false,
      stopped: null,
      // This view placed it from its own Plan next (slice 6c).
      startedBy: "plan_next",
      startedFor: [],
      notMetAfter: null,
      steers: [],
      notes: [],
    };
    // A read asked before this round started does not know it.
    this.#planRoundsRead += 1;
    this.#planRoundsShown = this.#planRoundsRead;
    this.planRoundsGoalId = started.goalId;
    this.planRounds = [
      placed,
      ...this.planRounds.filter((round) => round.roundId !== placed.roundId),
    ];
    this.planRoundsState = "ready";
    this.runningRounds = [
      {
        roundId: started.roundId,
        targetId: started.targetId,
        goalId: started.goalId,
        harnessSessionId: started.harnessSessionId,
        stage: started.harnessSessionId === null ? null : 1,
        startedAt: started.startedAt,
      },
      ...this.runningRounds.filter(
        (round) => round.roundId !== started.roundId,
      ),
    ];
  }

  /**
   * Reads the open goal's conversation into {@link goalConversation}.
   *
   * The floor is taken
   * **before** the request leaves. The difference is what the empty answers mean: a goal
   * nobody has talked to answers `absent`, which is not an absence of prose but an absence
   * of a conversation, and the chat renders it by showing no group rather than an empty one.
   */
  async loadGoalConversation(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    // New session (slice 6a): nothing to read until its first message opens it.
    if (this.goalNewSession) return;
    if (this.goalConversationGoalId !== goalId) {
      this.goalConversation = undefined;
      this.goalConversationGoalId = goalId;
    }
    this.goalConversationState = "loading";
    this.goalConversationDetail = "";
    const floor = this.#activityHighWater();
    // Taken before the request leaves, like the floor and for the same reason: what the
    // answer can possibly contain is decided at the moment it is asked for, and a turn sent
    // during the round trip is one no answer to this request holds.
    const through = this.goalTurns.length;
    // And which visit asked, which is what `through` alone cannot express: see
    // {@link #goalConversationVisit}. Taken here, compared below.
    const visit = this.#goalConversationVisit;

    const call = await this.client.goalConversation(
      this.serverUrl,
      targetId,
      goalId,
      this.goalSessionId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    /*
     * The same goal, and not the same visit: A → B → A inside one round trip.
     *
     * The guard above cannot see it — `openGoalId` is this goal again — and the cost of
     * missing it is not a stale block of prose but a **swallowed message**: visit one's
     * `through` would be installed over visit two's turns, which are numbered from 1 again,
     * and a re-sent sentence the stale replay happens to contain would be cancelled against
     * it. Dropped whole rather than partly honoured, because none of the three fields below
     * is about the conversation on screen.
     */
    if (visit !== this.#goalConversationVisit) return;

    if (call._tag === "Unreachable") {
      this.goalConversationState = "failed";
      this.goalConversationDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.goalConversationState = "failed";
      this.goalConversationDetail = this.#refusalText(
        call.error,
        "This goal's conversation could not be read.",
      );
      return;
    }
    this.goalConversation = call.value;
    this.goalConversationFloor = floor;
    this.goalConversationThrough = through;
    this.goalConversationState = "ready";
    // What the agent waits on the operator for, as the server holds it now (slice 4b).
    this.goalQuestion = call.value.question ?? undefined;
  }

  /**
   * Asks the open goal-agent session what still waits on the operator, once the docked
   * question is gone (goal port P7): the dock holds one question, and another — a critical
   * action, or the harness's own question — may have arrived behind it. Only the question is
   * taken from the answer; the transcript on screen is left as it is. Nothing is docked over
   * a question that arrived meanwhile, and never the question just settled: the harness may
   * still list it for a moment after it took the answer.
   */
  async #rereadGoalQuestion(goalId: string, settledId: string) {
    const targetId = this.viewTargetId;
    const session = this.goalChatSession;
    if (targetId === "" || this.openGoalId !== goalId || this.goalNewSession)
      return;
    const call = await this.client.goalConversation(
      this.serverUrl,
      targetId,
      goalId,
      this.goalSessionId,
    );
    if (
      call._tag !== "Ok" ||
      this.viewTargetId !== targetId ||
      this.openGoalId !== goalId ||
      this.goalChatSession !== session ||
      this.goalQuestion !== undefined ||
      call.value.question?.questionId === settledId
    )
      return;
    this.goalQuestion = call.value.question ?? undefined;
  }

  /** Reads the open goal's planner questions and notes into {@link plannerChannels}. */
  async loadPlannerChannels(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    const call = await this.client.plannerChannels(
      this.serverUrl,
      targetId,
      goalId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    /*
     * A read that failed keeps the section — the questions, their Answer, the notes — and
     * drops only the states, which may no longer be true (slice 4b L3; fix 1, M1). The
     * sentence says why, and the read is tried again. An answer from the server that is a
     * failure (a 500) is not "no server answered".
     */
    if (call._tag === "Unreachable" || call._tag === "Refused") {
      if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      if (this.plannerChannels?.goalId !== goalId)
        this.plannerChannels = undefined;
      this.plannerChannelsStale = true;
      this.plannerChannelsDetail =
        call._tag === "Refused"
          ? `${this.#refusalText(
              call.error,
              "This goal's planner questions and notes could not be read.",
            )} The notes' states are hidden until they can; trying again.`
          : /\b[45]\d\d\b|StatusCode|status code/i.test(call.detail)
            ? "The server could not read this goal's planner questions and notes. The notes' states are hidden until it can; trying again."
            : "No server answered at this address. The notes' states are hidden until one does; trying again.";
      this.#plannerChannelsRetry?.();
      this.#plannerChannelsRetry = this.countdown.after(
        PLANNER_CHANNELS_RETRY_MS,
        () => {
          if (this.openGoalId === goalId && this.plannerChannelsStale)
            void this.loadPlannerChannels(goalId);
        },
      );
      return;
    }
    this.#plannerChannelsRetry?.();
    this.#plannerChannelsRetry = undefined;
    this.plannerChannelsStale = false;
    this.plannerChannelsDetail = "";
    // A question that was open on the last read and is answered now is the one just
    // answered: Overview highlights it until the page is left (H1e).
    const before =
      this.plannerChannels?.goalId === goalId
        ? this.plannerChannels
        : undefined;
    const answered = call.value.questions.find(
      (question) =>
        question.state === "answered" &&
        before?.questions.find((was) => was.questionId === question.questionId)
          ?.state === "open",
    );
    if (answered !== undefined)
      this.plannerQuestionAnswered = answered.questionId;
    this.plannerChannels = call.value;
  }

  /**
   * One note of the open goal and its state, as its channels say it now (fix 1, M1): what
   * Overview and the chat's card both draw. `undefined` when the channels are not read, so
   * nothing guesses a state.
   */
  plannerNote(number: number):
    | {
        readonly view: GoalPlannerChannelsView["notes"][number];
        readonly state: NoteState;
        readonly intents: readonly string[];
      }
    | undefined {
    const channels = this.plannerChannels;
    if (channels === undefined || channels.goalId !== this.openGoalId)
      return undefined;
    const view = channels.notes.find((note) => note.number === number);
    if (view === undefined) return undefined;
    const rounds =
      this.planRoundsGoalId === this.openGoalId ? this.planRounds : [];
    return {
      view,
      state: noteState(
        view,
        this.openGoalView?.status,
        rounds,
        this.openGoalView !== undefined && goalNeverStarted(this.openGoalView),
      ),
      intents: (view.resolution?.intentIds ?? []).map(
        (id) =>
          this.intents.find((intent) => intent.intentId === id)?.question ?? id,
      ),
    };
  }

  #plannerQuestionSays(questionId: string, detail: string) {
    this.plannerQuestionDetail = {
      ...this.plannerQuestionDetail,
      [questionId]: detail,
    };
  }

  /**
   * Answer on a planner question (H1): the server sends the goal agent the question in the
   * goal chat, opening one if none is open (V2(slice 6): a new session per Answer). The page
   * goes to Chat, where the agent works the answer out with the operator and confirms it in
   * the dock; nothing is answered until the agent records it.
   *
   * `fromChat` is the empty Chat tab doing it by itself ({@link openChatOnPlannerQuestion}):
   * it moves nobody who has gone to another tab since, and `tries` counts how often it has
   * asked after a chat another request is opening.
   */
  async answerPlannerQuestion(
    questionId: string,
    fromChat = false,
    tries = 0,
  ): Promise<void> {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "") return;
    if (this.plannerQuestionBusy.includes(questionId)) return;
    const question = this.plannerChannels?.questions.find(
      (each) => each.questionId === questionId,
    );
    this.plannerQuestionBusy = [...this.plannerQuestionBusy, questionId];
    this.#plannerQuestionSays(questionId, "");
    // The goal's first chat: the Chat tab says it is being opened, whoever asked for it.
    const opening =
      fromChat || this.goalChatlessQuestion !== undefined
        ? { questionId, question: question?.question ?? "", refused: "" }
        : undefined;
    this.goalChatOpening = opening;
    // False once the goal was left, or another Answer took the chat over.
    const current = () =>
      opening !== undefined && this.goalChatOpening === opening;
    const refuse = (detail: string) => {
      this.#plannerQuestionSays(questionId, detail);
      if (opening !== undefined && current())
        this.goalChatOpening = { ...opening, refused: detail };
    };
    const after = this.#activityHighWater() ?? 0;
    const call = await this.client.answerPlannerQuestion(
      this.serverUrl,
      targetId,
      goalId,
      questionId,
    );
    this.plannerQuestionBusy = this.plannerQuestionBusy.filter(
      (each) => each !== questionId,
    );
    this.#agentSessionsMoved(targetId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Unreachable") {
      refuse(
        "No server answered at this address, so the goal agent was not asked.",
      );
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      const detail = this.#refusalText(
        call.error,
        "The goal agent was not asked.",
      );
      // Not a refusal to the Chat tab: the chat it wants is already being opened, by this
      // page before a reload or by another tab.
      if (
        fromChat &&
        "reason" in call.error &&
        call.error.reason === "already_sent"
      ) {
        if (opening !== undefined && current())
          await this.#goalChatOpenedElsewhere(goalId, opening, detail, tries);
        return;
      }
      refuse(detail);
      void this.loadPlannerChannels(goalId);
      return;
    }
    if (fromChat && !current()) {
      // The goal was left and opened again meanwhile: what is on screen now is another
      // visit's, so the session is listed and nothing of that visit's is cleared.
      void this.loadGoalSessions(goalId);
      void this.loadGoalConversation(goalId);
      return;
    }
    this.goalChatOpening = undefined;
    // Answer opens a NEW goal-agent session (slice 6a): the chat moves onto it.
    // Words still in the goal's empty chat stay in it, unless they are being sent already.
    this.#clearGoalChat(opening !== undefined && !this.goalSending);
    this.goalNewSession = false;
    this.goalSessionId = call.value.goalSessionId;
    this.goalSessionAccepted = call.value.goalSessionId;
    void this.loadGoalSessions(goalId);
    // The click, in this tab's chat, as **bit's** line (fix 1, M2): bit sent the brief, not
    // the operator. The same words the replay draws for the stored brief.
    this.goalTurns = [
      ...this.goalTurns,
      {
        index: this.goalTurns.length + 1,
        text: answerBriefLine(question),
        at: Date.now(),
        after,
        from: "bit",
      },
    ];
    // No note (bug-forge C2 fix 2, L1): bit's own line, the session's first turn, already
    // says what opened it, and the server's sentence about a first message is not true of
    // a session bit opened with its brief.
    this.goalSessionNote = "";
    this.goalAgentRuntime = {
      instanceId: call.value.instanceId,
      providerId: call.value.providerId,
      modelId: call.value.modelId,
    };
    if (call.value.conversation !== "continued") {
      void this.loadGoalConversation(goalId);
    }
    if (!fromChat) this.showGoalTab("chat");
  }

  /**
   * Opens the goal's first chat on the planner question it waits on, as Answer does: on the
   * goal's own goal-agent settings (round chatquestion). Not over a message being written, a
   * file attached or a harness picked for the session: those are the operator opening it
   * their own way, and the question goes to the agent with their message.
   */
  openChatOnPlannerQuestion(): void {
    const question = this.goalChatOpensOn;
    if (
      question === undefined ||
      this.goalSending ||
      this.goalMessage.trim() !== "" ||
      this.goalFiles.items.length > 0 ||
      this.goalSessionPickStaged !== undefined
    )
      return;
    void this.answerPlannerQuestion(question.questionId, true);
  }

  /**
   * The goal's first chat is being opened by another request: shown once the goal lists it.
   * Until then the server is asked again every {@link GOAL_CHAT_OPENING_RETRY_MS} — it opens
   * the chat itself if that other request failed — and after
   * {@link GOAL_CHAT_OPENING_TRIES} the server's sentence is said and the box is given back.
   */
  async #goalChatOpenedElsewhere(
    goalId: string,
    opening: NonNullable<App["goalChatOpening"]>,
    detail: string,
    tries: number,
  ): Promise<void> {
    await this.loadGoalSessions(goalId);
    if (this.goalChatOpening !== opening) return;
    if (this.goalSessions.length > 0) {
      this.goalChatOpening = undefined;
      this.goalNewSession = false;
      void this.loadGoalConversation(goalId);
      return;
    }
    if (tries >= GOAL_CHAT_OPENING_TRIES) {
      this.goalChatOpening = { ...opening, refused: detail };
      return;
    }
    this.#goalChatOpeningRetry = this.countdown.after(
      GOAL_CHAT_OPENING_RETRY_MS,
      () => {
        if (this.goalChatOpening === opening)
          void this.answerPlannerQuestion(opening.questionId, true, tries + 1);
      },
    );
  }

  /** Reopen on an answered planner question (H1e): open again, its answer kept. */
  async reopenPlannerQuestion(questionId: string) {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "") return;
    if (this.plannerQuestionBusy.includes(questionId)) return;
    this.plannerQuestionBusy = [...this.plannerQuestionBusy, questionId];
    this.#plannerQuestionSays(questionId, "");
    const call = await this.client.reopenPlannerQuestion(
      this.serverUrl,
      targetId,
      goalId,
      questionId,
    );
    this.plannerQuestionBusy = this.plannerQuestionBusy.filter(
      (each) => each !== questionId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Unreachable") {
      this.#plannerQuestionSays(
        questionId,
        "No server answered at this address, so the question was not reopened.",
      );
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.#plannerQuestionSays(
        questionId,
        this.#refusalText(call.error, "The question was not reopened."),
      );
      return;
    }
    this.plannerChannels = call.value;
    void this.refreshGoal(goalId);
    void this.loadGoalBriefing(goalId);
  }

  /**
   * Dismiss on an open planner question (round uata, UAT item 4): one that became moot is
   * withdrawn. Nothing is recorded as its answer; it leaves the open count and Needs your
   * attention.
   */
  async dismissPlannerQuestion(questionId: string) {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "") return;
    if (this.plannerQuestionBusy.includes(questionId)) return;
    this.plannerQuestionBusy = [...this.plannerQuestionBusy, questionId];
    this.#plannerQuestionSays(questionId, "");
    const call = await this.client.dismissPlannerQuestion(
      this.serverUrl,
      targetId,
      goalId,
      questionId,
    );
    this.plannerQuestionBusy = this.plannerQuestionBusy.filter(
      (each) => each !== questionId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Unreachable") {
      this.#plannerQuestionSays(
        questionId,
        "No server answered at this address, so the question was not dismissed.",
      );
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.#plannerQuestionSays(
        questionId,
        this.#refusalText(call.error, "The question was not dismissed."),
      );
      // Answered or dismissed elsewhere meanwhile: show the channels as they stand.
      void this.loadPlannerChannels(goalId);
      return;
    }
    this.plannerChannels = call.value;
    void this.refreshGoal(goalId);
    void this.loadGoalBriefing(goalId);
  }

  /**
   * Sends the operator's answers to the goal agent's question (slice 4b's dock). **Edit
   * first** on "Send this note to the planner?" also puts the quoted note in the composer,
   * so the operator can reword it (A9 H2e).
   */
  async answerGoalQuestion(answers: QuestionAnswers) {
    await this.#settleGoalQuestion("answer", answers);
  }

  /** Dismisses the goal agent's question: it is told the operator declined. */
  async dismissGoalQuestion() {
    await this.#settleGoalQuestion("dismiss", undefined);
  }

  dismissGoalQuestionRefusal() {
    this.goalQuestionRefusal = undefined;
  }

  async #settleGoalQuestion(
    how: "answer" | "dismiss",
    answers: QuestionAnswers | undefined,
  ) {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    const question = this.goalQuestion;
    if (
      targetId === "" ||
      goalId === "" ||
      question === undefined ||
      this.goalQuestionBusy
    )
      return;
    this.goalQuestionBusy = true;
    // The session the answer goes to: its notice belongs under that session alone.
    const session = this.goalChatSession;
    const call =
      how === "answer"
        ? await this.client.answerGoalQuestion(
            this.serverUrl,
            targetId,
            goalId,
            question.questionId,
            answers ?? {},
            this.goalChatSession,
          )
        : await this.client.dismissGoalQuestion(
            this.serverUrl,
            targetId,
            goalId,
            question.questionId,
            this.goalChatSession,
          );
    this.goalQuestionBusy = false;
    this.#agentSessionsMoved(targetId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Ok") {
      if (this.goalQuestion?.questionId === question.questionId) {
        this.goalQuestion = undefined;
        // Another question may wait behind this one (goal port P7).
        void this.#rereadGoalQuestion(goalId, question.questionId);
      }
      // An outcome the operator must see (slice 6a fix 4, F1): an approval whose delivery
      // bit could not confirm. The dock is gone, so the line under the box says it, until
      // that session's next message, and only under that session (slice 6b).
      if (call.value.notice !== undefined)
        this.goalAnswerNotice = { session, text: call.value.notice };
      // A critical action answered (slice 6a): Needs you and the picker's dot
      // move with it.
      // YOLO mode's question (round yolo1): the goal may be in it now.
      if (question.tag !== undefined) {
        void this.loadGoalSessions(goalId);
        void this.refreshGoal(goalId);
      }
      const edit =
        how === "answer" ? noteToEdit(question, answers ?? {}) : undefined;
      if (edit !== undefined && this.goalMessage.trim() === "")
        this.goalMessage = edit;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    this.goalQuestionRefusal = {
      title: how === "answer" ? "Answers not sent" : "Question not dismissed",
      sentence:
        call._tag === "Refused"
          ? this.#refusalText(call.error, "The goal agent's harness refused.")
          : "No server answered at this address, so whether it was passed on is not known. Your answers are kept; try again once the server is back.",
    };
    // No longer waiting: read the conversation again, which says what it holds now.
    if (
      call._tag === "Refused" &&
      call.error._tag === "QuestionRefused" &&
      call.error.reason === "settled"
    ) {
      this.goalQuestion = undefined;
      void this.loadGoalConversation(goalId);
    }
  }

  /**
   * One stored upload's bytes, for an attachment chip in an operator's turn on the target on
   * screen (A6 U13): the server serves it only from a session's own `uploads/` folder. An
   * expired session signs out, as every call does; anything else is a sentence for the chip.
   */
  async loadUploadedFile(path: string): Promise<LoadedFile> {
    const targetId = this.viewTargetId;
    if (targetId === "") {
      return { _tag: "none", detail: "No target is open." };
    }
    const call = await this.client.uploadedFile(this.serverUrl, targetId, path);
    if (call._tag === "Ok") return { _tag: "file", bytes: call.value };
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") this.signOut("expired");
      return {
        _tag: "none",
        detail: this.#refusalText(call.error, "The server would not serve it."),
      };
    }
    return { _tag: "none", detail: "No server answered at this address." };
  }

  /**
   * Says what the operator typed to the open goal's agent.
   *
   * **The turn is recorded locally the moment the server accepts it, and not before.** A
   * message that was refused never appears in the conversation: the agent did not hear it,
   * and a row claiming otherwise would be the chat inventing a turn. The composer keeps the
   * text on a refusal so it can be sent again once whatever was wrong is fixed.
   *
   * It does **not** wait for the agent. The route answers `202` once the session has the
   * message, and what the agent says arrives on the live stream like everything else — so
   * {@link goalAwaiting} is what the strip reads, not this promise.
   *
   * `priorUnavailable` is put on screen through {@link goalSessionNote} rather than
   * swallowed. It is true exactly once per restart, and it is the only way an operator
   * learns that the conversation they can see above is not the one they are now talking to.
   */
  async sendGoalMessage() {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    const text = this.goalMessage.trim();
    if (targetId === "" || goalId === "" || this.goalSending) return;
    // Files with no words are not sent (A6 U13), and say so in the dialog.
    if (text === "" && this.goalFiles.items.length > 0) {
      this.goalFiles.refuse(FILES_WITHOUT_WORDS);
      return;
    }
    if (text === "") return;
    // The files go in the same request, and leave the composer once the server has them.
    const sending = this.goalFiles.items;
    this.goalSending = true;
    this.goalSendDetail = "";
    if (this.goalAnswerNotice?.session === this.goalChatSession)
      this.goalAnswerNotice = undefined;
    // Taken before the message goes, so the turn sorts before whatever the agent says in
    // answer to it. See `SentTurn.after`.
    const after = this.#activityHighWater() ?? 0;
    // And which visit sent it, for the reason `loadGoalConversation` takes one: an accepted
    // turn from a visit nobody is on would be appended to this visit's list, as a sentence
    // the operator did not type here.
    const visit = this.#goalConversationVisit;

    // New session (slice 6a) opens a fresh one; otherwise the session on screen.
    const fresh = this.goalNewSession;
    /*
     * What the pill staged for a session nothing has been said in (round uata, UAT item
     * 10). A goal's very first session takes it through New session's route too — the one
     * request that may name a harness and a model — and is still named after the goal.
     */
    const pick = this.goalSessionPickStaged;
    const call =
      fresh || pick !== undefined
        ? await this.client.newGoalSession(
            this.serverUrl,
            targetId,
            goalId,
            text,
            sending.map((item) => item.file),
            pick === undefined
              ? undefined
              : {
                  instanceId: pick.instanceId,
                  model: pick.model,
                  modelOptions: pick.modelOptions,
                },
          )
        : await this.client.sendGoalMessage(
            this.serverUrl,
            targetId,
            goalId,
            text,
            undefined,
            sending.map((item) => item.file),
            this.goalSessionId ??
              (this.goalConversation?.goalSessionId === null
                ? undefined
                : this.goalConversation?.goalSessionId),
          );
    this.#agentSessionsMoved(targetId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (visit !== this.#goalConversationVisit) return;
    this.goalSending = false;

    if (call._tag === "Unreachable") {
      this.goalSendDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      const detail = this.#refusalText(
        call.error,
        "That message was not delivered.",
      );
      // About its files: the F2 dialog, with the words and the files left in the composer.
      if (isFilesRefusal(call.error)) {
        this.goalFiles.refuse({ title: "Message not sent", sentence: detail });
        return;
      }
      this.goalSendDetail = detail;
      return;
    }

    this.goalTurns = [
      ...this.goalTurns,
      {
        index: this.goalTurns.length + 1,
        text,
        at: Date.now(),
        after,
        ...(call.value.attachments === undefined
          ? {}
          : { attachments: call.value.attachments }),
      },
    ];
    this.goalMessage = "";
    this.goalFiles.drop(sending.map((item) => item.id));
    // The session it landed in is the one on screen, and the URL's (slice 6a).
    if (fresh) this.goalNewSession = false;
    // No longer staged: the session opened on it. Kept for the pill until its row arrives.
    if (pick !== undefined && this.goalSessionPick === pick)
      this.goalSessionPick = {
        ...pick,
        openedSession: call.value.goalSessionId,
      };
    this.goalSessionId = call.value.goalSessionId;
    // The model switch's line talks about this message: it goes once it has run (L2).
    if (this.goalModelNotice?.session === call.value.goalSessionId)
      this.goalModelNotice = { ...this.goalModelNotice, sent: true };
    this.goalSessionAccepted = call.value.goalSessionId;
    void this.loadGoalSessions(goalId);
    // Not on a `continued` turn, which changes nothing the operator can see. On an
    // `opened` *or* a `resumed` one it does: both mean this process was not holding the
    // session when the message arrived, and the note is the sentence saying which happened.
    this.goalSessionNote =
      call.value.conversation === "continued" ? "" : call.value.note;
    // What the agent is actually running on, which only an accepted turn states. See
    // {@link goalAgentRuntime}.
    this.goalAgentRuntime = {
      instanceId: call.value.instanceId,
      providerId: call.value.providerId,
      modelId: call.value.modelId,
    };
    /*
     * The conversation is live now, which the replay read before it was.
     *
     * Not on a `continued` turn: it changes nothing the replay said, and re-reading it
     * would replace the block an operator is reading mid-sentence. On an `opened` one the
     * replay is about a session this process no longer holds — or about no session at all
     * — and leaving it on screen would attribute the last conversation's words to this
     * one. On a `resumed` one the words on screen are still this conversation's, and the
     * re-read is what makes them *live* rather than a replay: the same session, now held
     * here, so the feed and the history agree about which session is speaking.
     */
    if (call.value.conversation !== "continued") {
      void this.loadGoalConversation(goalId);
    }
  }

  /**
   * The highest activity publish order this tab has seen, or `undefined` for none.
   *
   * Read across every live item rather than only this round's, because the counter is one
   * per process: an entry numbered below the high-water mark cannot be one that arrives
   * later, whichever round or attempt it belongs to. See {@link goalConversationFloor}.
   */
  #activityHighWater(): number | undefined {
    let highest: number | undefined;
    for (const item of this.liveItems) {
      const order = activityOrder(item);
      if (order === undefined) continue;
      if (highest === undefined || order > highest) highest = order;
    }
    return highest;
  }

  /**
   * Stops one planner round on the open goal.
   *
   * **It settles the round; it does not pause it and there is no resume.** By the time the
   * server answers, the harness has been asked to interrupt, the row is `interrupted`, the
   * round's credential is revoked and its write fence is superseded — so anything the
   * planner tries to write afterwards is refused by the store, not merely ignored. Work
   * carried on after an interruption is a new round, which is why there is no second
   * control here.
   *
   * The answer is the settled row, placed straight into {@link planRounds} so the
   * separator's status changes on the same tick the control disappears, and
   * {@link loadRunningRounds} follows because the round leaving the fiber map is what the
   * stop control is keyed on.
   */
  /**
   * Stop butler (ST3c, B): ends the round's butler stage only. The round goes on to its
   * planners, so it stays in {@link runningRounds}; its row comes back with the butler's
   * stage `interrupted`, and the stage list re-reads. A refusal — the butler ended a moment
   * before — is said beside the control, and the rounds are read again.
   */
  async stopButler(roundId: string): Promise<boolean> {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.butlerStopping !== "")
      return false;
    this.butlerStopping = roundId;
    this.butlerStopDetail = "";
    try {
      const call = await this.client.stopButler(
        this.serverUrl,
        targetId,
        goalId,
        roundId,
      );
      this.#agentSessionsMoved(targetId);
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId)
        return false;
      if (call._tag === "Unreachable") {
        this.butlerStopDetail = "No server answered at this address.";
        return false;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return false;
        }
        this.butlerStopDetail = this.#refusalText(
          call.error,
          "The butler was not stopped.",
        );
        void this.loadPlanRounds(goalId);
        return false;
      }
      const round = call.value;
      this.planRounds = this.planRounds.map((each) =>
        each.roundId === round.roundId ? { ...round } : each,
      );
      void this.loadPlanRounds(goalId);
      return true;
    } finally {
      this.butlerStopping = "";
    }
  }

  async stopRound(roundId: string) {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.roundStopping !== "") return;
    this.roundStopping = roundId;
    this.roundStopDetail = "";
    try {
      const call = await this.client.stopRound(
        this.serverUrl,
        targetId,
        goalId,
        roundId,
      );
      this.#agentSessionsMoved(targetId);
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (call._tag === "Unreachable") {
        this.roundStopDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.roundStopDetail = this.#refusalText(
          call.error,
          "That round was not stopped.",
        );
        // A refusal usually means the round settled on its own while the page was open, so
        // what this tab believes about the fiber map is stale. Re-read both halves.
        void this.loadRunningRounds();
        void this.loadPlanRounds(goalId);
        return;
      }
      const settled = call.value;
      this.planRounds = this.planRounds.map((round) =>
        round.roundId === settled.roundId ? { ...settled } : round,
      );
      this.runningRounds = this.runningRounds.filter(
        (round) => round.roundId !== settled.roundId,
      );
      void this.loadRunningRounds();
      void this.loadPlanRounds(goalId);
    } finally {
      this.roundStopping = "";
    }
  }

  /* ── Intents ─────────────────────────────────────────────────────────────── */

  #intentsAsked = 0;

  /**
   * Reads the open goal's intents into {@link intents}.
   *
   * **It reads. It does not navigate**: it asks about the goal the view already names, and
   * an answer for a goal or target the operator has since left is dropped. The list is kept
   * while it reloads *if it is this goal's*, so a refresh after a run settles does not blank
   * the rows the operator is looking at.
   */
  async loadIntents(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    if (this.intentsGoalId !== goalId) {
      this.intents = [];
      this.intentRunOrder = undefined;
      this.intentsGoalId = goalId;
    }
    this.intentsState = "loading";
    this.intentsDetail = "";
    const asked = ++this.#glanceAsked;
    const read = ++this.#intentsAsked;

    const call = await this.client.intents(this.serverUrl, targetId, goalId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    // An older answer never puts a status back that a later read moved on.
    if (read !== this.#intentsAsked) return;

    if (call._tag === "Unreachable") {
      this.intentsState = "failed";
      this.intentsDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.intentsState = "failed";
      this.intentsDetail = this.#refusalText(
        call.error,
        "This goal's intents could not be read.",
      );
      return;
    }
    this.intents = call.value.intents.map((intent) => ({ ...intent }));
    this.intentRunOrder = call.value.runOrder;
    this.intentsState = "ready";
    this.intentsRead = true;
    // At a glance follows the list it summarises (slice 5b): the same derivation over it.
    this.#showGlance(asked, goalGlance(goalId, this.intents));
  }

  /**
   * Reads Overview's At a glance from the server (goal-loop slice 5b). A failed read leaves
   * what is shown: the Intents list's next read fills it as well.
   */
  async loadGlance(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    const asked = ++this.#glanceAsked;
    const call = await this.client.goalGlance(this.serverUrl, targetId, goalId);
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    if (call._tag !== "Ok") return;
    this.#showGlance(asked, call.value);
  }

  /** Shows a glance unless one asked for later is already shown. */
  #showGlance(asked: number, view: GoalGlanceView) {
    if (asked < this.#glanceShown) return;
    this.#glanceShown = asked;
    this.goalGlanceView = view;
  }

  /**
   * Opens one intent on the Intents tab (Recent intent changes, slice 5b): every status
   * shown, its details open, and its row scrolled to and focused once it is drawn.
   */
  /**
   * Overview's All intents (slice 5b fix 1, L6): the Intents tab, focus on its first row —
   * or its heading when it has none — never the page.
   */
  showAllIntents() {
    if (this.openGoalId === "") return;
    this.#closeTranscript();
    this.intentPageId = "";
    this.openGoalTab = "intents";
    this.intentShown = { intentId: "", at: Date.now() };
  }

  showIntent(intentId: string, observationId?: string, attemptId?: string) {
    if (this.openGoalId === "") return;
    // Back to the open intent from its attempt's page (A12): the page is put away.
    this.#closeTranscript();
    this.intentPageId = "";
    this.openGoalTab = "intents";
    this.intentStatusFilter = "all";
    this.intentExpanded = intentId;
    this.intentShown = { intentId, observationId, attemptId, at: Date.now() };
  }

  /**
   * Reads the open goal's briefing into {@link goalBriefing}.
   *
   * **It reads. It does not navigate**, like {@link loadIntents}: it asks about the goal
   * the view already names and drops an answer for a goal or target the operator has since
   * left. The previous briefing is kept while it reloads *if it is this goal's*, so a
   * refresh after an observation lands does not blank the panel being read.
   *
   * The over-the-ceiling refusal is handled as an answer rather than as a broken read,
   * because that is what it is: the server built the briefing, measured it, and declined
   * to hand it over. Both numbers are kept so the panel names them.
   */
  async loadGoalBriefing(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    if (this.goalBriefingGoalId !== goalId) {
      this.goalBriefing = undefined;
      this.goalBriefingGoalId = goalId;
    }
    this.goalBriefingState = "loading";
    this.goalBriefingDetail = "";
    this.goalBriefingSize = undefined;
    this.goalBriefingCeiling = undefined;

    const call = await this.client.goalBriefing(
      this.serverUrl,
      targetId,
      goalId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;

    if (call._tag === "Unreachable") {
      this.goalBriefing = undefined;
      this.goalBriefingState = "failed";
      this.goalBriefingDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      if (call.error._tag === "GoalBriefingRefused") {
        this.goalBriefingSize = call.error.sizeChars;
        this.goalBriefingCeiling = call.error.maxChars;
      }
      // Cleared, not kept: a briefing that is over the ceiling has no shorter version, and
      // leaving the last readable one on screen would show a planner input that no longer
      // exists.
      this.goalBriefing = undefined;
      this.goalBriefingState = "failed";
      this.goalBriefingDetail = this.#refusalText(
        call.error,
        "This goal's briefing could not be read.",
      );
      return;
    }
    this.goalBriefing = { ...call.value };
    this.goalBriefingState = "ready";
  }

  #goalObservationsRead = 0;
  /** Reads what the add-intent form can anchor to: the open goal's observations. */
  async loadGoalObservations(goalId: string) {
    const targetId = this.viewTargetId;
    if (targetId === "" || this.openGoalId !== goalId) return;
    this.goalObservationsState = "loading";
    const read = ++this.#goalObservationsRead;
    const call = await this.client.goalObservations(
      this.serverUrl,
      targetId,
      goalId,
    );
    if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
    // An older answer never puts a triage state back that a later read moved on.
    if (read !== this.#goalObservationsRead) return;
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    if (call._tag !== "Ok") {
      // Anchors are optional, so a failed read costs the picker and not the form: an
      // intent can still be added as a new top-level direction. What was read of this goal
      // before stays: leaving the goal is what clears it.
      this.goalObservationsState = "failed";
      return;
    }
    this.goalObservations = call.value.observations.map((entry) => ({
      ...entry,
    }));
    this.goalObservationsState = "ready";
  }

  openIntentForm() {
    this.intentFormOpen = true;
    this.intentQuestion = "";
    this.intentAnchors = [];
    this.intentDimension = "";
    this.intentNodes = "";
    this.intentCreateDetail = "";
    if (this.openGoalId !== "") void this.loadGoalObservations(this.openGoalId);
  }

  cancelIntentForm() {
    if (this.intentCreating) return;
    this.intentFormOpen = false;
    this.intentCreateDetail = "";
  }

  /** Ticks or unticks one observation as an anchor. */
  toggleAnchor(observationId: string) {
    this.intentAnchors = this.intentAnchors.includes(observationId)
      ? this.intentAnchors.filter((id) => id !== observationId)
      : [...this.intentAnchors, observationId];
    // A dimension belongs to the observation that raised it; it does not have to be one of
    // the anchors, so nothing is cleared here.
  }

  /**
   * Adds an intent under the open goal.
   *
   * The question is trimmed and must not be blank, checked here so an empty submit asks
   * the server nothing. A refusal keeps everything typed and shows the server's sentence
   * as written — for an anchoring refusal that sentence *is* the instruction, naming what
   * the id was and what to do instead — so it is not summarised into "invalid".
   */
  async createIntent() {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    const question = this.intentQuestion.trim();
    if (targetId === "" || goalId === "" || this.intentCreating) return;
    if (question.length === 0) {
      this.intentCreateDetail =
        "An intent needs a question: say what a bounded test could find out.";
      return;
    }
    this.intentCreating = true;
    this.intentCreateDetail = "";
    try {
      const call = await this.client.createIntent(
        this.serverUrl,
        targetId,
        goalId,
        {
          question,
          anchorObservationIds: [...this.intentAnchors],
          addressesDimension:
            this.intentDimension === "" ? null : this.intentDimension,
          nodes: this.intentNodes
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== ""),
        },
      );
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (call._tag === "Unreachable") {
        this.intentCreateDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.intentCreateDetail = this.#refusalText(
          call.error,
          "That intent was refused.",
        );
        return;
      }
      this.intents = [...this.intents, { ...call.value }];
      this.intentsGoalId = goalId;
      this.intentsState = "ready";
      this.intentFormOpen = false;
      this.intentQuestion = "";
      this.intentAnchors = [];
      this.intentDimension = "";
      this.intentNodes = "";
      // The goal's intent count moved, and creating wrote an event the header counts.
      void this.refreshGoal(goalId);
      void this.refreshTarget(targetId);
    } finally {
      this.intentCreating = false;
    }
  }

  /**
   * Opens one of the Intents tab's dialogs (goal-loop slice 5a). Suggest a worker… starts
   * from the chain's last worker's pill; Resume in another worker… from the chain's next
   * worker after the attempt it resumes, or that same worker when it was the last.
   */
  openIntentDialog(dialog: NonNullable<App["intentDialog"]>) {
    if (this.intentDialogBusy) return;
    this.intentDialog = dialog;
    this.intentDialogText = "";
    this.intentDialogDetail = "";
    this.atTargetLimit = false;
    // Suggest a worker… starts from the chain's last worker, the likeliest starting point
    // for "another model"; the pill is the operator's to change.
    const intent = this.intentById(dialog.intentId);
    // The goal's fallback worker is not the intent's own (round workerfb1).
    const lastWorker =
      intent === undefined ? undefined : ownWorkers(intent).at(-1);
    const last = lastWorker?.pill;
    this.intentDialogPill =
      dialog.kind === "suggest" && last !== undefined
        ? { ...last }
        : { harness: null, model: null, thinking: null };
    // The definitions as the goal's settings last read them, then read again (slice 5b).
    this.intentDialogDefinitions = this.goalSettings.goal?.definitions ?? [];
    const lastDefinition = lastWorker?.definitionId;
    // Suggest starts from the last worker's definition while it is still offered (an
    // archived one is never added); Resume from the chosen chain worker's own.
    this.intentDialogDefinition =
      dialog.kind === "suggest"
        ? lastDefinition !== undefined &&
          this.intentDialogDefinitions.some(
            (entry) => entry.id === lastDefinition && entry.role === "worker",
          )
          ? lastDefinition
          : WORKER_DEFINITION_ID
        : "";
    if (dialog.kind === "suggest" || dialog.kind === "resume")
      void this.#refreshDialogDefinitions(dialog.intentId);
    if (dialog.kind === "resume") {
      const intent = this.intentById(dialog.intentId);
      const from = intent?.attemptList.find(
        (attempt) => attempt.attemptId === dialog.attemptId,
      );
      this.intentDialogWorker =
        intent === undefined ? 0 : resumeWorkerIndex(intent, from);
    }
  }

  /** Reads the target's definitions again for an open dialog's worker picker (slice 5b). */
  async #refreshDialogDefinitions(intentId: string) {
    const targetId = this.viewTargetId;
    const goalId = this.intentById(intentId)?.goalId ?? this.openGoalId;
    if (targetId === "" || goalId === "") return;
    const call = await this.client.goalSettings(
      this.serverUrl,
      targetId,
      goalId,
    );
    if (call._tag !== "Ok") return;
    if (this.intentDialog?.intentId !== intentId) return;
    this.intentDialogDefinitions = call.value.definitions;
  }

  closeIntentDialog() {
    if (this.intentDialogBusy) return;
    this.intentDialog = null;
    this.intentDialogText = "";
    this.intentDialogDetail = "";
  }

  /**
   * Sends the open dialog's request. A refusal keeps the dialog open with the server's
   * sentence; success closes it and puts the answer in the list (or re-reads the list for a
   * stop or a resume, whose answer is a run).
   */
  async submitIntentDialog() {
    const dialog = this.intentDialog;
    const targetId = this.viewTargetId;
    // The goal whose lists are read again; "" on the Needs you page with none open.
    const goalId = this.openGoalId;
    const fromNeedsYou = this.needsYouOpen;
    if (dialog === null || targetId === "") return;
    if (goalId === "" && !fromNeedsYou) return;
    if (this.intentDialogBusy) return;
    const text = this.intentDialogText.trim();
    if (dialog.kind === "reject" && text === "") {
      this.intentDialogDetail =
        "Say why it must not be tested: the reason stays on the intent.";
      return;
    }
    // The route's rule, checked first so a vague reason never leaves the browser (thin
    // briefing 4): the planner reads it as closing this intent only.
    if (dialog.kind === "reject" && !isSpecificReason(text)) {
      this.intentDialogDetail = SPECIFIC_REASON_REFUSAL;
      return;
    }
    this.intentDialogBusy = true;
    this.intentDialogDetail = "";
    this.atTargetLimit = false;
    try {
      const call =
        dialog.kind === "reject"
          ? await this.client.rejectIntent(
              this.serverUrl,
              targetId,
              dialog.intentId,
              { reason: text },
            )
          : dialog.kind === "suggest"
            ? await this.client.suggestWorker(
                this.serverUrl,
                targetId,
                dialog.intentId,
                {
                  definitionId:
                    this.intentDialogDefinition === ""
                      ? WORKER_DEFINITION_ID
                      : this.intentDialogDefinition,
                  pill: { ...this.intentDialogPill },
                  ...(text === "" ? {} : { why: text }),
                },
              )
            : dialog.kind === "stop"
              ? await this.client.stopRun(
                  this.serverUrl,
                  targetId,
                  dialog.attemptId,
                  text,
                )
              : await this.client.resumeIntent(
                  this.serverUrl,
                  targetId,
                  dialog.intentId,
                  {
                    fromAttemptId: dialog.attemptId,
                    workerIndex: this.intentDialogWorker,
                    // Another definition than the chain worker's own (slice 5b).
                    ...(this.intentDialogDefinition === "" ||
                    this.intentDialogDefinition ===
                      this.intentById(dialog.intentId)?.chain.at(
                        this.intentDialogWorker,
                      )?.definitionId
                      ? {}
                      : { definitionId: this.intentDialogDefinition }),
                  },
                );
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (call._tag === "Unreachable") {
        this.intentDialogDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        const error = call.error as { readonly _tag: string };
        if (error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.intentDialogDetail = this.#refusalText(
          call.error as object,
          dialog.kind === "reject"
            ? "That intent could not be rejected."
            : dialog.kind === "suggest"
              ? "That worker could not be added."
              : dialog.kind === "stop"
                ? "That worker could not be stopped."
                : "That intent could not be resumed.",
        );
        this.atTargetLimit = isTargetLimit(call.error as object);
        if (goalId !== "") void this.loadIntents(goalId);
        if (fromNeedsYou) void this.needsYou.load(targetId);
        return;
      }
      if (dialog.kind === "reject" || dialog.kind === "suggest") {
        const view = call.value as IntentView;
        this.intents = this.intents.map((intent) =>
          intent.intentId === dialog.intentId ? { ...view } : intent,
        );
        if (dialog.kind === "reject" && this.runIntentId === dialog.intentId)
          this.runIntentId = "";
      } else {
        if (dialog.kind === "stop") {
          this.stopFocus = { intentId: dialog.intentId, at: Date.now() };
          // The goal agent's approved stop got there first (slice 6a fix 4, L4): said
          // against the intent's row, since the dialog closes.
          const first = (call.value as RunStopped)
            .alreadyStoppedAtGoalAgentRequest;
          if (first !== undefined) {
            this.intentMoveDetail = alreadyStoppedSentence(first);
            this.intentMoveDetailId = dialog.intentId;
          }
        }
        if (dialog.kind === "resume" && fromNeedsYou) {
          this.needsYou.ran(dialog.intentId, "Resumed");
        } else if (dialog.kind === "resume") {
          const started = call.value as { readonly attemptId: string };
          if (!this.intentPageOpen) this.intentExpanded = dialog.intentId;
          this.attemptFocus = {
            intentId: dialog.intentId,
            attemptId: started.attemptId,
            at: Date.now(),
          };
          // Asked from the attempt's own page (A12 ⋯ menu; the orchestrator's decision on
          // bug-forge C3's open question 6): the new attempt's page opens, under the same goal.
          if (
            this.attemptPageOpen &&
            this.transcriptAttemptId === dialog.attemptId
          )
            void this.loadTranscript(targetId, started.attemptId);
        }
        if (goalId !== "") void this.loadIntents(goalId);
      }
      this.#agentSessionsMoved(targetId);
      if (goalId !== "") void this.refreshGoal(goalId);
      void this.refreshTarget(targetId);
      this.intentDialog = null;
      this.intentDialogText = "";
    } finally {
      this.intentDialogBusy = false;
    }
  }

  /** Which intent an approve or reopen is out for, and what the last one was refused with. */
  intentMovingId = $state("");
  intentMoveDetail = $state("");
  intentMoveDetailId = $state("");

  /**
   * Approves a proposed intent, or reopens one the planner closed (goal-loop slice 4a):
   * either way it becomes open and may run. A refusal is shown against its row, and the
   * list is re-read.
   */
  async moveIntent(intentId: string, move: "approve" | "reopen") {
    const targetId = this.viewTargetId;
    const goalId = this.openGoalId;
    if (targetId === "" || goalId === "" || this.intentMovingId !== "") return;
    this.intentMovingId = intentId;
    this.intentMoveDetail = "";
    this.intentMoveDetailId = "";
    try {
      const call =
        move === "approve"
          ? await this.client.approveIntent(this.serverUrl, targetId, intentId)
          : await this.client.reopenIntent(this.serverUrl, targetId, intentId);
      if (this.viewTargetId !== targetId || this.openGoalId !== goalId) return;
      if (call._tag === "Unreachable") {
        this.intentMoveDetail = "No server answered at this address.";
        this.intentMoveDetailId = intentId;
        return;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.intentMoveDetail = this.#refusalText(
          call.error,
          move === "approve"
            ? "That intent could not be approved."
            : "That intent could not be reopened.",
        );
        this.intentMoveDetailId = intentId;
        await this.loadIntents(goalId);
        return;
      }
      this.intents = this.intents.map((intent) =>
        intent.intentId === intentId ? { ...call.value } : intent,
      );
      void this.refreshTarget(targetId);
      void this.refreshGoal(goalId);
    } finally {
      this.intentMovingId = "";
    }
  }

  /** Aims the run box at one intent. */
  chooseRun(intentId: string) {
    this.runIntentId = intentId;
    this.runDetail = "";
    this.atTargetLimit = false;
    this.runFallback = null;
  }

  /**
   * Starts the aimed intent's run from the Run dialog (bug-forge C2): its harness › model ›
   * thinking pill, when the operator changed it from what would run anyway (`picked`), is the
   * run's pick; otherwise nothing is picked and the intent's chain decides, worker 1 first,
   * as a run with no pick always has.
   */
  async startRunWith(pill: ModelPill, picked: boolean) {
    await this.startRun(picked ? runChoiceOf(pill, this.harnesses) : {});
  }

  /** Takes the run box off its intent without running anything. */
  clearRunChoice() {
    if (this.starting) return;
    this.runIntentId = "";
    this.runDetail = "";
  }

  /* ── New target ──────────────────────────────────────────────────────────── */

  /**
   * Opens the create-target **page** (A3).
   *
   * `dialogOpen` is gone from this path: A3 turns the dialog into a page and leaves the
   * folder browser as the only modal. The fields keep their names — `dialogChosen`,
   * `dialogName`, `dialogScope` — because renaming them would touch every test and every
   * binding for a word, and the comment that says what they are costs nothing.
   *
   * **It starts no import and asks nothing about one.** A target is made from a folder, a
   * name and a note; the importer is the Scope page's ({@link openImporter}).
   */
  openNewTarget() {
    // Coming here from inside a target can mean coming from its Auto-load page, whose panel
    // is polling an import. The loop reschedules itself after every answer, so a screen
    // change alone leaves a fiber polling an import nobody is looking at.
    this.stopWatchingImport();
    this.importerOpen = false;
    this.screen = "new-target";
    this.dialogChosen = "";
    this.dialogSelection = "";
    this.dialogName = "";
    this.dialogScope = "";
    this.dialogPathError = "";
    this.createState = "idle";
    this.createDetail = "";
    this.duplicateOf = "";
    this.folderPickerOpen = false;
    void this.browseTo(this.dialogRoot === "" ? undefined : this.dialogRoot);
    // The fleet root, for the one sentence on this form that says where the database goes.
    // Asked here rather than at sign-in because this is the only screen that needs it, and
    // asked rather than remembered because `restore` is the only other path that learns it
    // — a tab that signed in rather than reloaded would otherwise have no answer at all.
    void this.loadFleetRoot();
  }

  /**
   * Leaves the create-target page without creating anything.
   *
   * Back to wherever the operator came from, which is the target list when there are
   * targets and the welcome screen when there are not — the same decision `toAllTargets`
   * makes, so Cancel and the breadcrumb agree.
   */
  cancelNewTarget() {
    this.screen = "welcome";
    this.folderPickerOpen = false;
    this.createState = "idle";
    this.createDetail = "";
  }

  /** Opens the folder browser, which is the only modal A3 keeps. */
  openFolderPicker() {
    this.folderPickerOpen = true;
    // Seeded with the folder the form already has, and the listing below lands on it, so
    // the picker opens showing one path rather than two.
    this.dialogSelection = this.dialogChosen;
    void this.browseTo(
      this.dialogChosen !== ""
        ? this.dialogChosen
        : this.dialogRoot === ""
          ? undefined
          : this.dialogRoot,
    );
  }

  /**
   * Takes the folder the picker is showing and closes it.
   *
   * The picker "does one thing and hands back one value", which is what lets it be modal
   * without trapping anything: the operator lands back on the form with the path filled and
   * every other field as they left it.
   */
  useChosenFolder() {
    // Always through `chooseFolder`, because that is the only thing that clears a refusal
    // — and this button is the only way out the refusal offers. It used to call it only
    // when nothing had been selected yet, so an operator who typed a path into the picker
    // landed back on a form still showing the old folder, still showing the refusal, with
    // Create still disabled and no other exit on screen.
    this.chooseFolder(
      this.dialogSelection !== "" ? this.dialogSelection : this.dialogPath,
    );
    this.folderPickerOpen = false;
  }

  /**
   * Selects a row in the picker without committing it to the form.
   *
   * The commit is "Use this folder", and keeping the two apart is what lets Cancel mean
   * cancel: a selection made and then abandoned leaves the form's folder alone.
   */
  selectFolder(path: string) {
    this.dialogSelection = path;
  }

  /* ── The Auto-load page ───────────────────────────────────────────────────── */

  /**
   * Opens the Auto-load page on the open target (A6 D1).
   *
   * **The target is already in hand**, which is the point of moving the importer here from
   * the create-target page: nothing is registered by this, and nothing about the target is
   * asked again. What it asks the server is the same two things the create-target page
   * asked while the operator typed — which harnesses are ready, and which model an import
   * would run on — for `importerModel`'s reason: a descriptor is observed when the server
   * built its harnesses, so the picker is told rather than holding an id.
   *
   * **It resumes before it resets.** An import this tab started on this target and that is
   * still running is shown as its panel again, and watched again — "Continue in
   * background" and the crumbs both stop the poll, and a form offered over a running import
   * is a second session writing into the same scope. A settled import is not resumed: the
   * operator comes back for another go, and gets a clean form.
   */
  openImporter(sessionId?: string) {
    const targetId = this.viewTargetId;
    if (targetId === "") return;
    this.#retireArrivalNote();
    this.importerOpen = true;
    // The target's indexed sessions beside an empty one to type into. What the index held
    // when the page was reached is shown at once and read again below, so the list is never
    // blank for the length of a round trip.
    this.importer.begin(
      this.importerIndexTargetId === targetId ? this.#indexedSessions() : [],
      this.#importerServer(targetId),
    );
    // "Continue that session": select it. Prompting it is a later slice, so this only puts
    // it on screen, read-only until the operator types.
    if (sessionId !== undefined) this.importer.open(sessionId);
    this.importStartDetail = "";
    this.importStarting = false;
    void this.loadHarnesses();
    void this.loadImporterModel();
    void this.loadImporterSessions(targetId);
    if (this.#agentsTargetId !== targetId) void this.loadAgents(targetId);

    const running =
      this.scopeImportId !== "" &&
      this.scopeImportTargetId === targetId &&
      (this.scopeImport === undefined || this.scopeImport.status === "running");
    if (running) {
      this.importerPhase = "importing";
      this.watchImport(targetId, this.scopeImportId);
      return;
    }
    this.importerPhase = "form";
    this.programLinks = [{ id: 1, url: "" }];
    this.#nextLinkId = 2;
    this.pickedImportInstanceId = "";
    this.pickedImportModel = "";
    this.#pickFromMemory = false;
    // The model last picked for a new session here, over D15's rule, when the catalogue
    // already read can honour it; otherwise once `loadHarnesses` has read it.
    this.#useRememberedModel();
    this.importPickerOpen = false;
    this.importModelQuery = "";
    this.scopeImport = undefined;
    this.scopeImportId = "";
    this.scopeImportTargetId = "";
    this.scopeImportDetail = "";
  }

  /**
   * Starts an import of the typed links on the open target.
   *
   * **A refusal to start leaves the form where it is**, with the server's sentence beside
   * it: no harness, a picked instance that is not ready, a target that will not open. The
   * operator's links are still there to be fixed or tried again, which is the whole
   * reason it is a value on the answer rather than a state change.
   *
   * The import's id is recorded even if the operator has left the page by the time the
   * server answers. The session is running either way, and an id this tab did not keep is
   * an import {@link openImporter} could never offer to resume.
   */
  async startScopeImport() {
    const targetId = this.viewTargetId;
    const links = this.usableLinks;
    if (targetId === "" || links.length === 0 || this.importStarting) return;
    this.importStarting = true;
    this.importStartDetail = "";
    // Normalised against the descriptors this tab is holding and absent when nothing was
    // set — the run composer's rule, and the function the server resolves with again.
    const importOptions = explicitModelOptionSelections(
      this.importModelDescriptors,
      this.pickedImportModelOptions,
    );
    const call = await this.client.startScopeImport(this.serverUrl, targetId, {
      programLinks: links,
      // Absent unless the operator actually overrode something, which is what lets the
      // server apply D15's rule to the catalogue it observed. Sending the model this page
      // is *showing* would make the browser the authority on a descriptor it only read,
      // and would pin an import to a model id that may have been retired since it loaded.
      ...(this.pickedImportInstanceId !== "" ||
      this.pickedImportModel !== "" ||
      importOptions !== undefined
        ? {
            importModel: {
              ...(this.pickedImportInstanceId === ""
                ? {}
                : { instanceId: this.pickedImportInstanceId }),
              ...(this.pickedImportModel === ""
                ? {}
                : { model: this.pickedImportModel }),
              ...(importOptions === undefined
                ? {}
                : { modelOptions: importOptions }),
            },
          }
        : {}),
    });
    this.importStarting = false;
    this.#agentSessionsMoved(targetId);

    if (call._tag === "Ok") {
      const started = call.value.scopeImport;
      if (started === null) {
        this.importStartDetail =
          call.value.importDetail ?? "The importer could not be started.";
        return;
      }
      this.scopeImportId = started.importId;
      this.scopeImportTargetId = targetId;
      this.scopeImport = undefined;
      this.scopeImportDetail = "";
      // Still on this page, on this target: the form becomes the panel. Otherwise the
      // import runs unwatched and the page resumes it when it is next opened.
      if (this.importerOpen && this.viewTargetId === targetId) {
        this.importerPhase = "importing";
        this.watchImport(targetId, started.importId);
      }
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.importStartDetail =
        "detail" in call.error && typeof call.error.detail === "string"
          ? call.error.detail
          : "The importer could not be started.";
      return;
    }
    this.importStartDetail = "No server answered at this address.";
  }

  /* ── Program links ────────────────────────────────────────────────────────── */

  addProgramLink() {
    if (this.programLinks.length >= SCOPE_IMPORT_MAX_LINKS) return;
    this.programLinks = [
      ...this.programLinks,
      { id: this.#nextLinkId++, url: "" },
    ];
  }

  /**
   * Removes one link row.
   *
   * The last row is emptied rather than removed, so the field the operator types into is
   * always on screen. A3 shows a field, not an empty space with a button under it.
   */
  removeProgramLink(id: number) {
    const left = this.programLinks.filter((link) => link.id !== id);
    this.programLinks =
      left.length === 0 ? [{ id: this.#nextLinkId++, url: "" }] : left;
  }

  setProgramLink(id: number, url: string) {
    this.programLinks = this.programLinks.map((link) =>
      link.id === id ? { ...link, url } : link,
    );
  }

  /* ── The agent registry ──────────────────────────────────────────────────── */

  /**
   * The target {@link loadAgents} last had the agents of, or `""`. Definitions belong to a
   * target (goal-loop slice 3), so the list is read again whenever the importer opens on
   * another target.
   */
  #agentsTargetId = "";

  /**
   * Reads the agents a conversation on this target can run as (`GET /targets/:id/agents`),
   * for the composer's agent chip (D7): this target's definitions for the role the importer
   * admits. A failure is silent and tried again on the next visit; until then the chip names
   * no agent and offers no list, and a first message goes as the server's default.
   */
  async loadAgents(targetId: string) {
    if (this.#agentsTargetId !== targetId) {
      this.#agentsTargetId = "";
      this.importer.forgetServerAgents();
    }
    const call = await this.client.agents(this.serverUrl, targetId);
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") this.signOut("expired");
      return;
    }
    if (call._tag === "Unreachable") return;
    if (this.viewTargetId !== targetId) return;
    this.#agentsTargetId = targetId;
    this.importer.setServerAgents(call.value);
  }

  /* ── The importer's model ─────────────────────────────────────────────────── */

  /**
   * Asks the server which model an import would run on (D15).
   *
   * One request, one rule, on the server, over the catalogue it observed. A refusal means
   * no harness is ready, which disables the checkbox and says why — rather than leaving it
   * enabled and letting the operator paste links nothing will ever read.
   */
  async loadImporterModel() {
    const call = await this.client.importerModel(this.serverUrl);
    if (call._tag === "Ok") {
      this.importerModel = call.value;
      this.importModelDetail = "";
      this.importModelNoHarness = false;
      return;
    }
    this.importerModel = undefined;
    this.importModelNoHarness =
      call._tag === "Refused" && call.error._tag === "ImporterModelUnavailable";
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      // `ImporterModelUnavailable` carries one; `Unauthenticated` does not, which is why
      // this reads the field rather than assuming the union has it.
      this.importModelDetail =
        "detail" in call.error && typeof call.error.detail === "string"
          ? call.error.detail
          : "No agent harness is ready, so program pages cannot be read.";
      return;
    }
    this.importModelDetail = "No server answered at this address.";
  }

  /**
   * Asks where this server keeps its fleet data.
   *
   * The probe is read-only and already carries both roots, so this is the cheapest true
   * answer available to a browser: `HUNT_ROOT` is the server's environment, and a form
   * that wanted to name the directory its database lands in had no other way to get it
   * right. A failure is silent on purpose — the form has a wording for "root unknown" and
   * an operator cannot act on "the server would not say where it keeps its own files"
   * while they are trying to name a target.
   */
  async loadFleetRoot() {
    const call = await this.client.probe(this.serverUrl);
    if (call._tag === "Ok") {
      this.huntRoot = call.value.huntRoot;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
    }
  }

  /**
   * Opens a new importer session on another harness (D6): a session is pinned to the harness
   * it started on, so a harness picked in an open session's picker is a new session, never a
   * move. The pick becomes the new session's — its harness, model and reasoning — and the
   * operator's draft, if any, is carried over to it rather than dropped.
   */
  startImporterSessionOn(
    instanceId: string,
    model: string,
    options: readonly ModelOptionSelection[],
  ) {
    this.importer.start({ keepDraft: true });
    this.pickedImportInstanceId = instanceId;
    this.pickedImportModel = model;
    this.#rememberImportModel();
    this.importModelQuery = "";
    this.importPickerOpen = false;
    this.importModelOptionsByModel = {
      ...this.importModelOptionsByModel,
      [`${instanceId}\u0000${model}`]: options,
    };
  }

  toggleImportPicker() {
    this.importPickerOpen = !this.importPickerOpen;
  }

  pickImportInstance(instanceId: string) {
    this.pickedImportInstanceId = instanceId;
    // A model belongs to one instance's catalogue, so a model picked on the old instance
    // means nothing on the new one. Cleared rather than carried, which is what stops the
    // screen showing a model the chosen harness has never heard of.
    this.pickedImportModel = "";
    this.importModelQuery = "";
    this.#rememberImportModel();
  }

  /**
   * Picks the importer's model. **The picker stays open**: the Reasoning column beside the
   * list is about the model just picked, and closing on the model would mean reopening to
   * use it.
   */
  pickImportModel(model: string) {
    this.pickedImportModel = model;
    this.#rememberImportModel();
  }

  /**
   * Keeps the harness and model the operator just picked for a new session on this target
   * (U8 review), so the next opening of the importer starts on them rather than on D15's
   * default. What is kept is what the chip now shows: a harness picked without a model is
   * that harness's default model. Only an operator's pick is kept, never a default.
   */
  #rememberImportModel(): void {
    this.#pickFromMemory = false;
    const targetId = this.viewTargetId;
    const instanceId = this.importInstance?.instanceId;
    const model = this.effectiveImportModel;
    if (targetId === "" || instanceId === undefined || model === "") return;
    this.modelMemory.write(this.serverUrl, targetId, { instanceId, model });
  }

  /**
   * Puts the chip on the model last picked for a new session on this target, when its
   * harness is ready and still lists it (`usableRemembered`). Nothing is changed otherwise,
   * so D15's rule — the server's resolved default — stands; and nothing is changed once the
   * operator has picked on this page, which a late catalogue read must not undo.
   */
  #useRememberedModel(): void {
    const targetId = this.viewTargetId;
    if (targetId === "" || !this.harnessesLoaded) return;
    const usable = usableRemembered(
      this.modelMemory.read(this.serverUrl, targetId),
      this.harnesses,
    );
    // Put on from memory by an earlier reading of the catalogue, which a newer one says
    // can no longer be honoured: back to D15's rule rather than a refusal at the send.
    if (this.#pickFromMemory && usable === undefined) {
      this.#pickFromMemory = false;
      this.pickedImportInstanceId = "";
      this.pickedImportModel = "";
      return;
    }
    if (this.pickedImportInstanceId !== "" || this.pickedImportModel !== "") {
      return;
    }
    if (usable === undefined) return;
    this.pickedImportInstanceId = usable.instanceId;
    this.pickedImportModel = usable.model;
    this.#pickFromMemory = true;
  }

  /** Whether the import pick on this page is {@link #useRememberedModel}'s, not the operator's. */
  #pickFromMemory = false;

  /** {@link pickModelOption}, for the importer's model and the importer's store. */
  pickImportModelOption(descriptorId: string, value: string) {
    const next = withModelOptionPicked(
      this.importModelOptionsByModel,
      this.importModelOptionKey,
      this.importModelDescriptors,
      descriptorId,
      value,
    );
    if (next !== undefined) this.importModelOptionsByModel = next;
  }

  /**
   * Lists one folder, server-side.
   *
   * The browser never reads the filesystem — it asks, and the server decides what the
   * string it was handed is allowed to name. A refusal is shown as the server worded it
   * rather than translated, because the five reasons it can give (`traversal`, `symlink`,
   * `outside_root`, `not_absolute`, `denied`) are distinctions the operator needs and
   * this screen has no better words for.
   *
   * On a refusal the listing is left where it was, so a mistyped path does not empty the
   * tree the operator was navigating.
   */
  async browseTo(path?: string) {
    this.dialogBusy = true;
    try {
      const call = await this.client.folders(this.serverUrl, path);
      if (call._tag === "Ok") {
        this.dialogPathError = "";
        this.dialogRoot = call.value.root;
        this.dialogPath = call.value.path;
        this.dialogParent = call.value.parent;
        // A selection older than the listing does not survive it. Navigating or typing a
        // path is the more recent statement of intent, and leaving the old row selected is
        // what put two paths on screen with the button taking the stale one. Harmless to
        // drop, because this is the picker's own selection and not the form's folder.
        if (this.dialogSelection !== call.value.path) this.dialogSelection = "";
        this.dialogEntries = call.value.entries.map((entry) => ({
          name: entry.name,
          path: entry.path,
        }));
        return;
      }
      if (call._tag === "Unreachable") {
        this.dialogPathError = "No server answered at this address.";
        return;
      }
      const error = call.error;
      // Dropped here too: a listing that was refused is still not the selected folder, so
      // the selection is older than what the tree is showing.
      if (this.dialogSelection !== this.dialogPath) this.dialogSelection = "";
      this.dialogPathError =
        "detail" in error && typeof error.detail === "string"
          ? error.detail
          : "That folder cannot be browsed.";
      if (error._tag === "Unauthenticated") this.signOut("expired");
    } finally {
      this.dialogBusy = false;
    }
  }

  /**
   * Picks a folder, and proposes its basename as the target's name.
   *
   * The duplicate check is no longer done here. A duplicate is a fact about the registry
   * and only the server knows it; guessing from the rows this tab happens to be holding
   * was how the prototype did it and it would be wrong the moment two tabs were open.
   */
  chooseFolder(path: string) {
    // The same folder again is not a change: it must not re-propose a name the operator
    // has since edited, and it must not wipe a refusal that is still true of this folder.
    // "Use this folder" on the folder already in the form is a confirmation, not an edit.
    if (path === this.dialogChosen) return;
    this.dialogChosen = path;
    this.dialogName = path.split("/").filter(Boolean).pop() ?? "";
    this.createState = "idle";
    this.createDetail = "";
    this.duplicateOf = "";
  }

  /**
   * Registers the chosen folder as a target.
   *
   * Four of the dialog's states come straight from typed server errors:
   * `TargetRefused` with `duplicate_*` is the "already a target" state and carries the id
   * to offer, `PathRefused`/`PathNotFound` is the "that folder cannot be read" state,
   * `invalid_name` is reported in the same place with the server's wording, and
   * `workspace_contains_fleet_root` is the one refusal retrying cannot fix — see
   * {@link CreateState}.
   *
   * The fifth, "migration failed", is deliberately *not* an error. A target whose file
   * fails to migrate is created, recorded and listed as unavailable while its neighbours
   * keep serving — that is the fleet's partial-failure policy, and it means the created
   * row comes back with `available: false`. So the dialog reads the created target rather
   * than a failure, which is why the rail and this dialog cannot disagree about what
   * happened.
   */
  async createTarget() {
    if (this.dialogChosen === "" || this.dialogName === "") return;
    this.createState = "creating";
    this.createDetail = "";
    // A folder, a name and a note — and no program links. The importer is started from the
    // Scope page, against the target this call is about to register (A6 D1).
    const call = await this.client.createTarget(this.serverUrl, {
      workspacePath: this.dialogChosen,
      name: this.dialogName,
      scopeNote: this.dialogScope,
    });

    if (call._tag === "Unreachable") {
      this.createState = "failed";
      this.createDetail = "No server answered at this address.";
      return;
    }
    if (call._tag === "Refused") {
      const error = call.error;
      const detail =
        "detail" in error && typeof error.detail === "string"
          ? error.detail
          : "";
      this.createDetail = detail;
      if (error._tag === "TargetRefused") {
        const refused = error as { reason: string; targetId: string };
        /*
         * Reason by reason, and never "duplicate unless invalid_name".
         *
         * That is what this read before `workspace_contains_fleet_root` existed, and the
         * default was the trap: a reason this build had not heard of rendered as "Already
         * a target" with an Open button pointing at an id nobody registered. A reason it
         * does not know now reads as the folder refusal, in the server's own words, which
         * is true of every refusal this screen can be sent.
         */
        if (
          refused.reason === "duplicate_workspace" ||
          refused.reason === "duplicate_target"
        ) {
          this.createState = "duplicate";
          this.duplicateOf = refused.targetId;
          return;
        }
        /*
         * `invalid_name` is about the name and says so.
         *
         * It landed on `denied` — "that folder cannot be used", with three sentences about
         * the folder and the one about the name buried among them, and Create disabled, so
         * the one field that could fix it was the one field whose correction changed
         * nothing. An unknown reason still lands on `denied`, which is the right default
         * (`duplicate` offered an Open button for an id nobody registered), and that state
         * now carries a way out of its own.
         */
        this.createState =
          refused.reason === "workspace_contains_fleet_root"
            ? "unusable"
            : refused.reason === "invalid_name"
              ? "invalid-name"
              : "denied";
        this.duplicateOf = "";
        return;
      }
      if (error._tag === "PathRefused" || error._tag === "PathNotFound") {
        this.createState = "denied";
        return;
      }
      if (error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.createState = "failed";
      return;
    }

    const answer = call.value;
    const created = answer.target;
    await this.loadTargets();
    if (!created.available) {
      // The target exists and is listed; it just cannot be opened yet. The form stays up
      // so the operator reads why, with the server's own failure text.
      this.createState = "failed";
      this.createDetail = created.detail;
      return;
    }
    this.createState = "idle";
    this.select(created.id);

    // Straight to the target. It has no scope, and the Scope page is where it says so and
    // offers to load one (A6 D1) — creating a target no longer starts an import, so there
    // is no panel to hand the page to.
    this.screen = "target";
    this.openTarget(created.id);
  }

  /* ── The "Loading the scope" panel (D16) ──────────────────────────────────── */

  /**
   * Polls one import until it settles.
   *
   * **Polled rather than streamed, and the reason is what the panel is.** It is a receipt
   * for writes that have already landed, read from an in-process registry — not a live
   * channel. The live transcript's socket exists because a run narrates for hours and an
   * operator watches it; an import writes a dozen rows over a minute, and a poll every
   * `IMPORT_POLL_MS` is both simpler and enough. It also means "Continue in background" is
   * a navigation rather than a mode: the import keeps running whether or not anybody is
   * polling it.
   */
  watchImport(targetId: string, importId: string) {
    this.stopWatchingImport();
    let stopped = false;
    const tick = async (): Promise<void> => {
      if (stopped) return;
      const call = await this.client.scopeImport(
        this.serverUrl,
        targetId,
        importId,
      );
      // A poll that came back after the operator moved on, or for an import that is no
      // longer the one being watched, is dropped. Without this a slow response can
      // overwrite a newer import's panel with an older one's receipt.
      if (stopped || this.scopeImportId !== importId) return;
      if (call._tag === "Ok") {
        this.scopeImport = call.value;
        this.scopeImportDetail = "";
        if (call.value.status === "running") return;
        this.stopWatchingImport();
        this.settleImport(call.value);
        return;
      }
      if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
        this.stopWatchingImport();
        this.signOut("expired");
        return;
      }
      // Anything else — an import this process has forgotten, a server that stopped
      // answering — sends the operator to where the writes are. There is nothing to do on
      // a panel whose subject is gone.
      this.stopWatchingImport();
      this.scopeImportDetail =
        call._tag === "Refused"
          ? ((call.error as { detail?: string }).detail ??
            "That import could not be read.")
          : "No server answered at this address.";
      this.toast = this.scopeImportDetail;
      // Forgotten, so not resumable: `openImporter` would otherwise offer the panel of an
      // import that no longer exists, poll it, and send the operator straight back here.
      this.scopeImportId = "";
      this.openAssetsFor(targetId);
    };
    /*
     * Rescheduled after each answer rather than fired on an interval.
     *
     * `Countdown` offers `after` and nothing else, which is the shape that actually suits
     * this: an interval would start a second request while the first was still out, and on
     * a slow link that is how a poll turns into a queue. Rescheduling means exactly one
     * request is in flight at a time, and the gap is measured from the answer rather than
     * from the request.
     */
    let cancelNext: (() => void) | undefined;
    const loop = async (): Promise<void> => {
      await tick();
      if (stopped) return;
      cancelNext = this.countdown.after(IMPORT_POLL_MS, () => void loop());
    };
    this.#stopPolling = () => {
      stopped = true;
      cancelNext?.();
      cancelNext = undefined;
    };
    void loop();
  }

  stopWatchingImport() {
    this.#stopPolling?.();
    this.#stopPolling = undefined;
  }

  /**
   * What happens when an import finishes on screen.
   *
   * **Nothing, when it wrote something.** The panel stays, showing the receipt and the
   * three exits, because the operator is on it to read what landed. A screen that jumped
   * away the instant the import finished would take the receipt with it.
   *
   * **A toast and a move to Assets, when it wrote nothing** (D15). Every link failing is
   * not an error state: the target is untouched and usable, with whatever scope it had,
   * and the Scope page already says what that means ("No scope authored for this
   * target", when it has none). Keeping someone on a dead progress panel to contemplate a
   * failure they cannot fix from there would be worse.
   *
   * **The toast carries `detail`, because this is the path where it is the whole message.**
   * An import that wrote nothing takes the operator off the panel, so the panel's own
   * status line is never read — and on a `finished` import that line is the session's
   * closing report, which is the only account of *why* nothing was written. The most
   * common real case is a program page that answers `200` with no scope in it: without the
   * report, "nothing could be read from those pages" is everything the operator is ever
   * told.
   */
  settleImport(view: ScopeImportView) {
    const wrote =
      view.totals.entriesIn + view.totals.entriesOut + view.totals.assets;
    if (wrote > 0) return;
    this.toast =
      view.status === "failed"
        ? `The scope could not be read: ${view.detail ?? "the importer did not start"}. Nothing was added — author it by hand here.`
        : `Nothing could be read from those pages, so nothing was added — author the scope by hand here.${
            view.detail === null ? "" : ` The importer reported: ${view.detail}`
          }`;
    this.openAssetsFor(view.targetId);
  }

  /** Opens a target on its Scope page. Where all three of the panel's exits lead. */
  openAssetsFor(targetId: string) {
    this.stopWatchingImport();
    this.folderPickerOpen = false;
    this.openTarget(targetId);
    this.toSection("assets");
  }

  /** The panel's first exit: go and read what was imported. */
  openImportedAssets() {
    this.openAssetsFor(
      this.scopeImportTargetId === ""
        ? this.selectedId
        : this.scopeImportTargetId,
    );
  }

  /**
   * The panel's second exit: leave it reading.
   *
   * Identical to the first in what it does to the import — which is nothing. The import is
   * a server-side fiber and was never driven from here. The difference is only where the
   * operator lands, and they land on the target either way; this one does not jump them to
   * Assets, because they said they were going to do something else.
   */
  continueImportInBackground() {
    const targetId =
      this.scopeImportTargetId === ""
        ? this.selectedId
        : this.scopeImportTargetId;
    this.stopWatchingImport();
    this.folderPickerOpen = false;
    this.openTarget(targetId);
  }

  /**
   * The panel's third exit: stop, keeping everything already written.
   *
   * **Stopping early is not a failure.** The entries written so far stay, and the rest is
   * the operator's to add — which is true because the importer writes as it reads rather
   * than batching to the end (D15). The answer carries the import as it stood at the stop,
   * so the panel's last render is the receipt for exactly what landed.
   */
  async stopImport() {
    const targetId = this.scopeImportTargetId;
    const importId = this.scopeImportId;
    if (targetId === "" || importId === "") return;
    this.stopWatchingImport();
    const call = await this.client.stopScopeImport(
      this.serverUrl,
      targetId,
      importId,
    );
    this.#agentSessionsMoved(targetId);
    if (call._tag === "Ok") {
      this.scopeImport = call.value;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.signOut("expired");
      return;
    }
    this.scopeImportDetail =
      call._tag === "Refused"
        ? ((call.error as { detail?: string }).detail ??
          "That import could not be stopped.")
        : "No server answered at this address.";
  }

  dismissToast() {
    this.toast = "";
  }

  /**
   * Starts a run against the open target.
   *
   * The compose box is cleared only once the server has accepted it. A box emptied
   * optimistically loses what the operator typed on every refusal, and a refusal here is
   * a normal answer — no harness, an unavailable target, a database that will not open.
   *
   * It does **not** wait for the run. The server answers when the run is going, and what
   * this method then does is refresh the running list so the screen shows a run in
   * progress rather than a submitted form.
   *
   * **What it sends is `choice`, and nothing else** (bug-forge C2 fix 1, M2): the Run
   * dialog's pill when the operator changed it, `{}` when they did not, which leaves the
   * choice to the intent's chain. Nothing is read from state another screen or an earlier
   * run left behind: a level picked for one run used to ride along on every later one,
   * and the server recorded it as the operator's pick.
   */
  async startRun(choice: RunChoice = {}) {
    const targetId = this.viewTargetId;
    const intentId = this.runIntentId;
    if (targetId === "" || intentId === "") return;
    if (this.starting) return;
    const fromNeedsYou = this.needsYouOpen;
    this.starting = true;
    this.runDetail = "";
    this.atTargetLimit = false;
    this.runFallback = null;
    try {
      const call = await this.client.startRun(
        this.serverUrl,
        targetId,
        intentId,
        choice,
      );
      this.#agentSessionsMoved(targetId);
      if (call._tag === "Unreachable") {
        this.runDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        const error = call.error;
        if (error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.runDetail =
          "detail" in error && typeof error.detail === "string"
            ? error.detail
            : "That run was refused.";
        this.atTargetLimit = isTargetLimit(error);
        // Re-read, because the likeliest refusal is the intent having been taken or the
        // goal ended since this list was loaded, and the row should then say so instead of
        // offering the same run again.
        if (this.openGoalId !== "") void this.loadIntents(this.openGoalId);
        if (fromNeedsYou) void this.needsYou.load(targetId);
        return;
      }
      if (fromNeedsYou && this.viewTargetId === targetId)
        this.needsYou.ran(intentId, "Run started");
      this.runIntentId = "";
      // The Start run button is gone with the run box's intent: the new attempt in its
      // intent's details takes focus once listed (fix 1, L5).
      if (!fromNeedsYou) {
        if (!this.intentPageOpen) this.intentExpanded = call.value.intentId;
        this.attemptFocus = {
          intentId: call.value.intentId,
          attemptId: call.value.attemptId,
          at: Date.now(),
        };
      }
      this.runFallback =
        call.value.instanceFallback === null
          ? null
          : {
              ...call.value.instanceFallback,
              ranOn: call.value.instanceId,
              intentId: call.value.intentId,
            };
      // The counts moved: a run writes an attempt and an event before it is answered, so
      // the header would otherwise be stale until the next open. A refresh and not a
      // navigation — if the operator opened something else while the start was in flight,
      // the right number of targets to move them back to is none.
      await this.refreshTarget(targetId);
      // The goals' counts, and the intent: it is claimed now, so its row must stop
      // offering a run.
      void this.loadGoals(targetId);
      if (this.openGoalId !== "") void this.loadIntents(this.openGoalId);
    } finally {
      this.starting = false;
    }
  }

  /**
   * Reads which harnesses this server configures.
   *
   * A failure leaves the list empty, which the composer reads as "nothing to pick from"
   * and falls back to letting the server choose — the run still starts, and the refusal
   * if there is no harness comes from the server with its own words. An empty picker is
   * better than a picker full of guesses.
   */
  /**
   * The asks of the harnesses with the server ({@link askHarnesses}), by the instance each
   * asks (`*`: all of them): a picker shows it is asking rather than a list that may be
   * about to change.
   */
  harnessesAsking = $state<ReadonlySet<string>>(new Set());
  /**
   * The state picker declared {@link harnesses} (a scenario): there is no server to ask, so
   * a picker opening shows them as they are.
   */
  harnessesDeclared = $state(false);
  readonly #harnessAsks = new Map<string, Promise<void>>();

  /**
   * Asks the server which models a harness offers now, for a picker that has just opened or
   * moved to another instance (fuq, R1-L1): the list it shows is that instance's answer, not
   * one read at sign-in, and another instance that is slow to answer does not hold it.
   * `instance` absent: every instance. An ask of the same instance while one is with the
   * server shares it; the server's own few-second reuse makes a repeat cheap.
   */
  askHarnesses(instance?: string): Promise<void> {
    if (this.harnessesDeclared) return Promise.resolve();
    const key = instance ?? "*";
    const pending = this.#harnessAsks.get(key);
    if (pending !== undefined) return pending;
    this.harnessesAsking = new Set([...this.harnessesAsking, key]);
    const asked = this.loadHarnesses(instance).finally(() => {
      this.harnessesAsking = new Set(
        [...this.harnessesAsking].filter((each) => each !== key),
      );
      this.#harnessAsks.delete(key);
    });
    this.#harnessAsks.set(key, asked);
    return asked;
  }

  /** Whether an ask that covers `instance` is with the server ({@link askHarnesses}). */
  askingHarness(instance?: string): boolean {
    return (
      this.harnessesAsking.has("*") ||
      (instance !== undefined && this.harnessesAsking.has(instance))
    );
  }

  async loadHarnesses(instance?: string) {
    const call = await this.client.harnesses(this.serverUrl, instance);
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") this.signOut("expired");
      return;
    }
    if (call._tag === "Unreachable") return;
    this.harnesses = call.value.map((entry) => ({ ...entry }));
    this.harnessesLoaded = true;
    if (this.importerOpen) this.#useRememberedModel();
    // The Auto-load page names each session's harness, and may be showing the id until now.
    if (this.importerOpen) this.importer.syncIndexed(this.#indexedSessions());
  }

  /* ── The live transcript ──────────────────────────────────────────────────── */

  /**
   * How many live items this tab keeps.
   *
   * A long run narrates thousands of moments and a browser that kept all of them would
   * grow a DOM nobody scrolls back through. The oldest are dropped, which is sound here in
   * a way it would not be on the server: everything on the record channel is still in the
   * target's event log, and {@link liveCursor} still says where this tab had got to.
   *
   * V2(chat): a busy target (many items from other subjects) can slide an earlier turn's
   * live reply and footer out of view until a reload. Proper V2: keep each conversation's
   * own items outside the shared sliding window.
   */
  static readonly LIVE_KEPT = 500;

  /**
   * How many item ids this tab remembers for the purpose of not showing one twice.
   *
   * Four times {@link App.LIVE_KEPT}, so an id can only fall out of memory long after the
   * item itself has fallen off the screen. The `#shown` field records what the bound costs
   * and why that multiple puts the cost out of reach in practice.
   */
  static readonly LIVE_IDS_KEPT = 2_000;

  /**
   * Opens the live transcript for one target, closing any other.
   *
   * **Asking for the same target twice is a no-op**, not a second connection. The hunt view
   * reaches here from opening a target and from a reload, and two sockets delivering the
   * same frames would be the one duplication the day's claim is about — the ids would
   * dedupe them, but a second socket is still a second socket.
   *
   * Switching target clears everything first; reconnecting the same target retains the
   * already shown items and resumes after their committed cursor.
   */
  watchLive(targetId: string) {
    if (this.liveWatching && this.liveTargetId === targetId) return;
    const sameTarget = this.liveTargetId === targetId;
    this.stopLive();
    this.liveTargetId = targetId;
    if (!sameTarget) {
      this.#feedGap = false;
      this.liveItems = [];
      this.liveCursor = 0;
      this.liveUsage = {};
      this.liveRetry = {};
      this.liveRecoveries = [];
      this.#shown = new Set();
      this.#shownOrder = [];
    }
    this.liveCaughtUp = false;
    if (!sameTarget) this.liveSkipped = 0;
    this.liveDetail = "";
    this.#reconnectFailures = 0;
    // An empty view must reconstruct from the start; an already populated view can
    // resume after its last delivered durable sequence. Activity has no replay cursor.
    this.#connectLive(
      targetId,
      this.liveItems.length === 0 ? 0 : this.liveCursor,
    );
  }

  #connectLive(targetId: string, cursor: number) {
    const generation = ++this.#liveGeneration;
    /*
     * Every partial goes when a connection opens (A6 U5): none is resent, and a block that
     * finished while the feed was down comes back — if at all — as a finished block on the
     * record of what the harness wrote, not as this connection's, so a partial kept from
     * the last one would stay beside it as a second, shorter copy.
     */
    this.liveItems = withoutPartials(this.liveItems);
    this.liveWatching = true;
    this.#armSilence(targetId);
    this.#stopLive = this.client.watchLive(this.serverUrl, targetId, {
      cursor,
      onFrame: (frame) => {
        if (generation !== this.#liveGeneration) return;
        if (frame._tag === "cursor" && frame.caughtUp) {
          const wasCatchingUp = !this.liveCaughtUp;
          const afterGap = this.#feedGap;
          this.#feedGap = false;
          this.#reconnectFailures = 0;
          this.liveReconnecting = false;
          this.liveDetail = "";
          if (wasCatchingUp) {
            void this.refreshTarget(targetId);
            // Needs you on every screen (round needsyou): what began or stopped waiting
            // while the feed was down, or while it first caught up, came as history.
            void this.needsYou.load(targetId);
            // The open Surface graph with it (round estate fix 1, M1): an asset recorded
            // while the feed was down, or while this page first read, arrived as history,
            // which refreshes nothing — and the rail beside the graph would say otherwise.
            // After a gap all of the graph: a round's butler may have merged segments in
            // it, and the goal's counts would keep the old paths (round graphids, R1-M1).
            if (
              this.navItem === "surface" &&
              this.surfaceGraph.targetId === targetId
            )
              void (afterGap
                ? this.surfaceGraph.treeMoved()
                : Promise.all([
                    this.surfaceGraph.assetsMoved(),
                    this.surfaceGraph.reachedMoved(),
                  ]));
            // The Observations page the same way (round obspage): the list with its panel,
            // or the one record on its own page.
            if (
              this.navItem === "observations" &&
              this.observations.targetId === targetId
            )
              void this.observations.refresh();
            // And the Scope page: an option set meanwhile came as history too.
            this.#refreshScopePage(targetId);
          }
          /*
           * Back after a gap (bug-forge C1 fix 1, M1): what changed meanwhile arrived as
           * history, which refreshes nothing, and a server restart's recovery is exactly
           * that — attempts it settled or left with an unknown outcome. So the lists that
           * say so are read again once, here.
           */
          if (wasCatchingUp && afterGap) {
            if (this.goalsTargetId === targetId) void this.loadGoals(targetId);
            if (this.openGoalId !== "") {
              void this.refreshGoal(this.openGoalId);
              void this.loadIntents(this.openGoalId);
              this.#readIntentRecordsAgain();
              void this.loadPlanRounds(this.openGoalId);
              // What was decided for the operator meanwhile, and the planner's questions
              // (round yolo1, R1-M2).
              void this.yolo.load(this.openGoalId);
              void this.loadPlannerChannels(this.openGoalId);
            }
            // The constraints that wait, for the rail's count and their open page.
            void this.constraints.load(targetId);
            // The findings too (round findpage, R1-M1): the rail counts the list once it
            // was read, on every screen.
            if (this.findings.targetId === targetId) this.#readFindingsAgain();
          }
        }
        this.applyLiveFrame(targetId, frame);
      },
      onClosed: (closed) => {
        /**
         * **The session going is handled before the target guard, and that order matters.**
         *
         * An expired token is a fact about this tab, not about the target it happened to be
         * watching, so it has to be acted on even if the operator has since navigated —
         * otherwise a tab that switched target at the wrong moment keeps a dead token and
         * goes on looking signed in. `signOut` clears the live state itself.
         */
        if (closed._tag === "unauthenticated") {
          this.signOut("expired");
          return;
        }
        if (generation !== this.#liveGeneration) return;
        // Everything else *is* about this connection, so news about one this tab has left
        // is dropped, exactly as `applyLiveFrame` drops a late frame from it.
        if (this.liveTargetId !== targetId) return;
        // The connection has already ended, so the watchdog has nothing left to watch for
        // and must not fire later and overwrite this sentence with its own.
        this.#cancelSilence?.();
        this.#cancelSilence = undefined;
        this.liveWatching = false;
        this.#stopLive = undefined;
        this.#scheduleReconnect(
          targetId,
          closed._tag === "ended"
            ? "The live connection ended."
            : "The live connection dropped.",
        );
      },
    });
  }

  #scheduleReconnect(targetId: string, reason = "The live connection ended.") {
    if (this.liveTargetId !== targetId) return;
    this.#feedGap = true;
    this.liveReconnecting = true;
    this.liveCaughtUp = false;
    this.liveDetail = `${reason} Reconnecting to the committed record. Live activity during the gap cannot be replayed.`;
    this.#cancelReconnect?.();
    const delay = Math.min(
      10_000,
      1_000 * 2 ** Math.min(this.#reconnectFailures++, 4),
    );
    this.#cancelReconnect = this.countdown.after(delay, () => {
      this.#cancelReconnect = undefined;
      if (this.liveTargetId !== targetId || !this.liveReconnecting) return;
      // A cursor is advanced only from committed items or cursor frames. Resume after it;
      // overlap is harmless because stable event ids are deduplicated below.
      this.#connectLive(targetId, this.liveCursor);
    });
  }

  /**
   * Forgets everything about the live transcript, connection included.
   *
   * One method because three exits need it and each of them needs *all* of it: signing out,
   * resetting to a scenario, and a deep link to a target the registry does not hold. Each
   * used to clear the fields it remembered to, which is how `#shown` kept one session's ids
   * across a sign-out and how `reset()` left a socket open against a server the scenario
   * picker had just pretended to leave.
   *
   * It is deliberately *not* what {@link stopLive} does. Stopping leaves what arrived on
   * screen, because an operator may still be reading it; this is for the exits where what is
   * on screen belongs to a session or a target that no longer exists.
   */
  #forgetLive() {
    // `stopLive` cancels the silence watchdog as well as the connection.
    this.stopLive();
    this.liveTargetId = "";
    this.liveItems = [];
    this.liveUsage = {};
    this.liveRetry = {};
    this.liveCursor = 0;
    this.liveCaughtUp = false;
    this.liveSkipped = 0;
    this.liveDetail = "";
    this.liveRecoveries = [];
    this.#shown = new Set();
    this.#shownOrder = [];
  }

  /**
   * Closes the live connection, if one is open.
   *
   * Leaves the items on screen. Navigating away from a target clears them — see
   * {@link watchLive} — but signing out or losing the view is not a reason to blank a
   * transcript the operator may still be reading, and the stop itself is not news:
   * {@link liveDetail} stays empty because nothing went wrong.
   */
  /**
   * The page was left for another (goal port P7): its live feed is closed now, not when the
   * document is thrown away.
   *
   * **A left page is not always thrown away.** Chrome keeps it in its back/forward cache
   * (`pagehide` with `persisted`, measured on the dev stack at every Overview ↔ Intents
   * navigation), and a cached page's open `/live` stream kept its connection. HTTP/1.1
   * allows six per host, so after a few navigations the new page's own API calls queued
   * behind the old pages' feeds for 10–25 s. Closed here, a page put away holds none; one
   * brought back by Back is re-watched by {@link pageShown}.
   */
  pageHidden() {
    if (
      this.liveTargetId !== "" &&
      (this.liveWatching || this.liveReconnecting)
    )
      this.#watchOnShow = this.liveTargetId;
    this.stopLive();
  }

  /**
   * The page is shown again: a page brought back from the back/forward cache re-watches the
   * target it was watching when it was left, resuming after its cursor.
   */
  pageShown() {
    const targetId = this.#watchOnShow;
    this.#watchOnShow = undefined;
    if (targetId !== undefined && targetId === this.liveTargetId)
      this.watchLive(targetId);
  }

  /** Whether the live feed broke since it last caught up: the next catch-up re-reads. */
  #feedGap = false;

  /** The target {@link pageHidden} stopped watching, for {@link pageShown}. */
  #watchOnShow: string | undefined = undefined;

  stopLive() {
    ++this.#liveGeneration;
    this.#stopLive?.();
    this.#stopLive = undefined;
    this.#cancelSilence?.();
    this.#cancelSilence = undefined;
    this.#cancelReconnect?.();
    this.#cancelReconnect = undefined;
    this.liveWatching = false;
    this.liveReconnecting = false;
  }

  /**
   * Arms the silence watchdog, replacing any armed before it.
   *
   * ## Why silence is the signal, and not the stream ending
   *
   * The obvious way to notice a dead connection is for the stream to end, and it is not a
   * reliable one. Observed in a browser: through the dev server's `/api` proxy the
   * downstream response **stayed open after the upstream closed**, so nothing ended, nothing
   * failed, and the transcript sat there showing `Live` and a cursor that would never move
   * again. Any buffering reverse proxy can do the same in a deployment. And when a close
   * *is* visible it arrives as an abrupt reset rather than an end-of-stream — which is how
   * `Bun.serve` hangs up on an idle connection — so even the visible case is not a tidy
   * signal.
   *
   * What is always true is that a healthy connection speaks. The server sends a
   * {@link LiveCursor} after every catch-up batch and then every
   * `LIVE_HEARTBEAT_SECONDS` whether or not anything is happening, so **silence longer than
   * `LIVE_SILENCE_LIMIT_SECONDS` is the only evidence of a drop that does not depend on
   * anyone telling us.** The limit is twice the heartbeat, so one late or lost heartbeat is
   * not read as a death and two in a row is.
   *
   * ## Why this cannot fire on a healthy slow run
   *
   * Because the heartbeat is not conditional on there being anything to report. A target
   * with nothing running still sends a cursor frame every heartbeat; a long catch-up sends
   * one after every page. Both re-arm this. The only way to go a whole
   * `LIVE_SILENCE_LIMIT_SECONDS` without a frame is for the frames to have stopped
   * arriving, which is the condition being detected.
   *
   * ## What it does not do
   *
   * Day 7 reconnects after this watchdog fires, from the last delivered record cursor.
   * Until catch-up finishes the panel says reconnecting, not live. Activity in the gap
   * remains unrecoverable.
   *
   * `targetId` is captured and re-checked when it fires, so a watchdog armed for a target
   * the operator has since left cannot overwrite the state of the one that replaced it.
   */
  #armSilence(targetId: string) {
    this.#cancelSilence?.();
    this.#cancelSilence = this.countdown.after(
      LIVE_SILENCE_LIMIT_SECONDS * 1_000,
      () => {
        this.#cancelSilence = undefined;
        if (this.liveTargetId !== targetId || !this.liveWatching) return;
        this.stopLive();
        this.#scheduleReconnect(
          targetId,
          `Nothing has arrived for ${LIVE_SILENCE_LIMIT_SECONDS} seconds.`,
        );
      },
    );
  }

  /**
   * Applies one frame.
   *
   * Separate from {@link watchLive} and taking the target it is for, which is what makes
   * the day's two claims testable without a connection:
   *
   * - **In store-assigned order.** Items are appended as they arrive and never re-sorted;
   *   {@link liveItems} records why that *is* the store's order for the record channel.
   * - **Without duplicates.** An id already shown is dropped, so a reconnect that re-reads
   *   a range of the record shows nothing twice.
   *
   * A frame naming a target this tab has left is dropped rather than applied. The guard is
   * the same one {@link refreshTarget} uses and is there for the same reason: a connection
   * that is being torn down can deliver one more frame after the operator has moved on.
   *
   * {@link liveCursor} only ever moves **forward**, and only from a record item or a cursor
   * frame. A cursor that could go backwards would make a reconnect re-read a range it had
   * already been shown — harmless, because of the deduplication above, but it would make
   * the cursor mean "somewhere I have been" rather than "everything up to here".
   */
  applyLiveFrame(targetId: string, frame: LiveFrame) {
    if (this.liveTargetId !== targetId) return;
    /**
     * Any frame at all is evidence the connection is alive, so the watchdog restarts here
     * and not in one of the branches below.
     *
     * Before the deduplication check on purpose: a frame this tab has already shown still
     * arrived, so it still proves the socket works. Keying liveness off *new* items would
     * have made a reconnect that re-read a range look like silence.
     */
    this.#armSilence(targetId);
    if (frame._tag === "opened") {
      this.liveSkipped = Math.max(this.liveSkipped, frame.skipped);
      // The cursor the server is reading after. Taken as the floor rather than ignored, so
      // a client that asked for nothing knows where the record it is being shown starts.
      this.liveCursor = Math.max(this.liveCursor, frame.from);
      return;
    }
    if (frame._tag === "cursor") {
      this.liveCursor = Math.max(this.liveCursor, frame.sequence);
      this.liveCaughtUp = frame.caughtUp;
      return;
    }
    if (frame._tag === "retry") {
      // The provider refused a call and the harness will ask again: a passing status on
      // the session's chat until something newer happens on it (`liveRetry`).
      const scope = usageScope(frame);
      if (scope !== undefined) {
        this.liveRetry = { ...this.liveRetry, [scope]: frame };
      }
      return;
    }
    // Anything else about a session makes its retry status stale: a call that answered,
    // its words, its turn's end, the server letting it go.
    this.#forgetRetry(usageScope(frame));
    if (frame._tag === "turnEnded") {
      // A session's turn ended: its row has gone from running to idle, which no item says
      // when the turn's last entry renders nothing (`LiveTurnEnded`, A7 U8b review).
      this.#agentSessionsStale(targetId);
      // The picker's states (slice 6a): a session went idle.
      if (frame.goalId !== null && frame.goalId === this.openGoalId)
        void this.loadGoalSessions(frame.goalId);
      this.#goalModelNoticeTurnEnded(frame);
      return;
    }
    if (frame._tag === "connection") {
      // The server let the session go (A7-Q, chat shell review 2): the list's liveness has
      // moved, and the importer's sessions read again (`noteConnection`). `closed` is the
      // only state since goal port D1: the others were OpenCode's narration connection.
      if (usageScope(frame) === undefined) return;
      this.importer.noteConnection(frame);
      // A goal chat closed because nobody used it: read again, for the line saying that the
      // next message reopens it, and an earlier reopen's note is over. Not over a message on
      // its way, whose answer says what it found and reads the chat itself.
      if (
        frame.goalId !== null &&
        this.isOpenGoalChat(frame) &&
        !this.goalSending
      ) {
        this.goalSessionNote = "";
        void this.loadGoalConversation(frame.goalId);
      }
      this.#agentSessionsMoved(targetId);
      // Its question, if it had one, is asked by nobody now.
      this.#needsYouStale(targetId);
      return;
    }
    if (frame._tag === "question") {
      // An agent asked the operator something, or stopped waiting (A7-Q): its chat docks or
      // gives the box back, and Needs you and the rail's count move now, not at the next
      // quiet moment.
      this.importer.noteQuestion(frame);
      // The goal chat's dock (slice 4b): a question its agent asked, or one it stopped
      // waiting on.
      //
      // One dock, and two kinds of question can wait in one goal-agent session at once
      // (goal port P7): a critical action of bit's, and a question the agent's own tool
      // asked (Claude Code's AskUserQuestion, Pi's ask_user_question). A question that
      // arrives while another is docked waits its turn rather than covering it; when the
      // docked one is answered or withdrawn, the session is asked what still waits — the
      // server serves a critical action first, then the harness's question.
      if (frame.goalId !== null && this.isOpenGoalChat(frame)) {
        if (frame.question !== null) {
          if (
            this.goalQuestion === undefined ||
            this.goalQuestion.questionId === frame.question.questionId
          )
            this.goalQuestion = frame.question;
        } else if (this.goalQuestion?.questionId === frame.questionId) {
          this.goalQuestion = undefined;
          void this.#rereadGoalQuestion(frame.goalId, frame.questionId);
        }
      }
      // A session's dock moved (a critical action asked or answered, slice 6a): the
      // picker's dot and the goal's Needs you follow.
      if (frame.goalId !== null && frame.goalId === this.openGoalId) {
        void this.loadGoalSessions(frame.goalId);
        void this.refreshGoal(frame.goalId);
      }
      this.#agentSessionsMoved(targetId);
      if (this.viewTargetId === targetId) this.needsYou.noteQuestion(frame);
      this.#needsYouStale(targetId);
      return;
    }
    if (frame._tag === "usage") {
      /*
       * One model call's measurement, kept against its own session and nothing else.
       *
       * It does **not** go through the deduplication below, and it has no `id` to go
       * through it with: a usage frame is not an item and there is nothing to show twice.
       * Two frames sharing a `callId` are the ordinary case — Claude Code delivers one call
       * as several frames and then states its output count once at turn end — and the rule
       * for all of them is the same, which is that the newest replaces the last.
       *
       * A frame naming no session is dropped. {@link usageScope} says why: a context figure
       * shown against the wrong agent is worse than none.
       */
      const scope = usageScope(frame);
      if (scope === undefined) return;
      this.liveUsage = { ...this.liveUsage, [scope]: frame };
      this.importer.noteUsage(frame);
      return;
    }
    /*
     * A partial (A6 U5): replaced by its `blockId`, never deduplicated by its `id` — that is
     * the frame's own and names nothing else, so remembering it would hide nothing that
     * could come again and would push real ids out of the bounded memory below. Nothing
     * else here is about a partial: it moves no cursor, takes nothing and refreshes nothing.
     */
    if (frame.streaming === true) {
      const placed = withBlock(this.liveItems, frame);
      if (placed !== undefined && placed !== this.liveItems) {
        this.#keepLive(placed);
      }
      // A turn's first words are a partial: a turn the harness opened itself (A6 U6).
      this.importer.noteActivity(frame);
      if (sessionFrame(frame)) this.#agentSessionsStale(targetId);
      return;
    }
    if (this.#shown.has(frame.id)) return;
    this.#shown.add(frame.id);
    this.#shownOrder.push(frame.id);
    if (this.#shownOrder.length > App.LIVE_IDS_KEPT) {
      const oldest = this.#shownOrder.shift();
      if (oldest !== undefined) this.#shown.delete(oldest);
    }
    if (frame.sequence !== null) {
      this.liveCursor = Math.max(this.liveCursor, frame.sequence);
    }
    // A finished block takes its partial's place; anything else is added at the end.
    this.#keepLive(
      withBlock(this.liveItems, frame) ?? [...this.liveItems, frame],
    );
    // A take is kept on its importer session, since this list slides (A6 U4 review).
    this.importer.noteTaken(frame);
    // And words from a session this tab thinks idle start its turn watch (A6 U6).
    this.importer.noteActivity(frame);
    this.#refreshIntentsFor(targetId, frame);
    this.#refreshGoalsListFor(targetId, frame);
    this.#refreshGoalStatusFor(targetId, frame);
    this.#refreshGoalBriefingFor(targetId, frame);
    this.#refreshPlanRoundsFor(targetId, frame);
    this.#refreshPlannerChannelsFor(targetId, frame);
    this.#refreshDecisionsFor(targetId, frame);
    this.#refreshFactsFor(targetId, frame);
    this.#refreshConstraintsFor(targetId, frame);
    this.#refreshNeedsYouFor(targetId, frame);
    this.#refreshFindingsFor(targetId, frame);
    this.#refreshObservationsFor(targetId, frame);
    this.#refreshAssetsFor(targetId, frame);
    this.#refreshEventLogFor(targetId, frame);
    if (sessionFrame(frame)) this.#agentSessionsStale(targetId);
  }

  /** Puts `next` on screen, the newest {@link App.LIVE_KEPT} of it. */
  #keepLive(next: readonly LiveItem[]) {
    this.liveItems = next.slice(Math.max(0, next.length - App.LIVE_KEPT));
  }

  /**
   * Re-reads the open goal's intents when the record says one of them moved.
   *
   * A run settling gives its intent back (to `open`, or `answered`), another tab may have
   * started or abandoned one, and none of that reaches this tab any other way — the
   * intents are read, not pushed. **Only once the history has finished arriving**: opening
   * a target replays its whole recent record, and a refresh per historical `run.settled`
   * would be a request storm that says nothing a single read does not.
   */
  #refreshIntentsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (
      frame.kind !== "run.started" &&
      frame.kind !== "run.settled" &&
      frame.kind !== "intent.added" &&
      frame.kind !== "intent.abandoned" &&
      frame.kind !== "intent.rejected" &&
      frame.kind !== "intent.chain" &&
      // The order the waiting ones start in (round intentorder): each one's place.
      frame.kind !== "plan.order.set" &&
      // A positive's triage moved (findings loop F4): its attempt's records, its intent's
      // pending card and what holds the intent open are all read from the intents.
      !frame.kind.startsWith("triage.") &&
      // A report moved (findings loop F6b-1): its intent's review-failed card is read from
      // the intents.
      !frame.kind.startsWith("report.") &&
      // A worker's session was compacted (findings loop PC): its attempt's count moved, and
      // no record event says so — the live marker is the only signal.
      !(
        frame.kind === "turn.other" &&
        frame.headline === "compacted" &&
        frame.attemptId !== null
      )
    ) {
      return;
    }
    if (this.openGoalId !== "") {
      void this.loadIntents(this.openGoalId);
      void this.refreshGoal(this.openGoalId);
      // Where an observation's triage stands is on the observation's own row.
      if (frame.kind.startsWith("triage.")) this.#readIntentRecordsAgain();
    }
  }

  /** The open goal's observations again, if an intent on screen has had them read. */
  #readIntentRecordsAgain() {
    if (this.openGoalId !== "" && this.goalObservationsState !== "idle")
      void this.loadGoalObservations(this.openGoalId);
  }

  /**
   * Re-reads the Goals list, while it is the screen, when the record says a goal's row moved
   * (bug-forge C1 fix 2, L1): an attempt started or settled, or an intent changed, anywhere —
   * through the API, the goal loop or another tab. The row's "Outcome unknown on N intents"
   * and its counts come from that read, and the Overview already follows the same records
   * through {@link #refreshIntentsFor}. Also when a goal agent saved an edit of a goal, which
   * leaves no record: its tool result says so, as in {@link #refreshGoalStatusFor}.
   *
   * Only what is on screen: a goal's own page re-reads its goal there, and a list or picker
   * nobody is looking at is read when it opens ({@link toSection}, {@link setGoalPicker}). Debounced by {@link GOALS_REFRESH_MS}, and only once the
   * history has arrived, for {@link #refreshIntentsFor}'s reason.
   */
  #refreshGoalsListFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (!this.#goalsListShown(targetId)) return;
    const recorded =
      frame.origin === "record" &&
      (frame.kind === "run.started" ||
        frame.kind === "run.settled" ||
        // What makes a goal need the operator, or no longer (round intentgroups).
        frame.goalStatus !== undefined ||
        frame.goalYolo !== undefined ||
        ["intent.", "triage.", "report.", "plan.question."].some((part) =>
          frame.kind.startsWith(part),
        ));
    if (!recorded && !this.#savedGoalEdit(frame)) return;
    if (this.#goalsRefresh !== undefined) return;
    this.#goalsRefresh = this.countdown.after(GOALS_REFRESH_MS, () => {
      this.#goalsRefresh = undefined;
      if (this.#goalsListShown(targetId)) void this.loadGoals(targetId);
    });
  }

  /**
   * Re-reads the target's facts when the record says one moved (F2 review 1, L1): one was
   * written, edited or retired — here, over the API or in another tab — so the open Facts
   * page shows the answer.
   *
   * Debounced by {@link GOALS_REFRESH_MS}, and only once the history has arrived, for
   * {@link #refreshIntentsFor}'s reason.
   */
  #refreshFactsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (frame.origin !== "record" || !frame.kind.startsWith("fact.")) return;
    if (this.#factsRefresh !== undefined) return;
    this.#factsRefresh = this.countdown.after(GOALS_REFRESH_MS, () => {
      this.#factsRefresh = undefined;
      if (this.viewTargetId === targetId) void this.facts.load(targetId);
    });
  }

  /**
   * Re-reads the target's constraints when the record says one moved (surface tree
   * ST3b-2): a worker proposed one, a butler judged one, or the operator decided, edited,
   * moved, retired or deleted one — here, over the API or in another tab. Whatever screen
   * is open: the rail's count of constraints waiting is the one sign that something waits,
   * and the open Constraints view shows the answer.
   *
   * Debounced by {@link GOALS_REFRESH_MS}, and only once the history has arrived, for
   * {@link #refreshIntentsFor}'s reason.
   */
  #refreshConstraintsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (frame.origin !== "record" || !frame.kind.startsWith("constraint."))
      return;
    if (this.#constraintsRefresh !== undefined) return;
    this.#constraintsRefresh = this.countdown.after(GOALS_REFRESH_MS, () => {
      this.#constraintsRefresh = undefined;
      if (this.viewTargetId === targetId) void this.constraints.load(targetId);
    });
  }

  /**
   * Re-reads what waits for the operator when the record says something began or stopped
   * waiting (round needsyou): an intent, its runs, its triage or its report, a planner
   * question, a constraint, a goal's status — by anyone, on any screen, since the rail and
   * the browser's tab show the number everywhere. A saved goal edit too, which leaves no
   * record. An agent's question is no record either: {@link applyLiveFrame} says so.
   */
  #refreshNeedsYouFor(targetId: string, frame: LiveItem) {
    const recorded =
      frame.origin === "record" &&
      (frame.goalStatus !== undefined ||
        [
          "intent.",
          "run.",
          "triage.",
          "report.",
          "plan.question.",
          "constraint.",
          "goal.",
        ].some((part) => frame.kind.startsWith(part)));
    if (recorded || this.#savedGoalEdit(frame)) this.#needsYouStale(targetId);
  }

  /** Debounced by {@link NEEDS_YOU_REFRESH_MS}, and only once the history has arrived. */
  #needsYouStale(targetId: string) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.#needsYouRefresh !== undefined) return;
    this.#needsYouRefresh = this.countdown.after(NEEDS_YOU_REFRESH_MS, () => {
      this.#needsYouRefresh = undefined;
      // The target open now, for {@link #refreshAssetsFor}'s reason.
      void this.needsYou.load(this.viewTargetId);
    });
  }

  /**
   * Re-reads the target's findings when the record says one moved (findings loop F6a): bit
   * stored one, the main agent qualified one, or the operator withdrew one. Whatever screen
   * is open, for the rail's count; the open Finding page too.
   *
   * Debounced by {@link GOALS_REFRESH_MS}, and only once the history has arrived, for
   * {@link #refreshIntentsFor}'s reason.
   */
  #refreshFindingsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (frame.origin !== "record" || !frame.kind.startsWith("finding.")) return;
    if (this.#findingsRefresh !== undefined) return;
    this.#findingsRefresh = this.countdown.after(GOALS_REFRESH_MS, () => {
      this.#findingsRefresh = undefined;
      this.#readFindingsAgain();
    });
  }

  /** The open target's list of findings and the open Finding page, as they are now. */
  #readFindingsAgain() {
    // The target open now, for {@link #refreshAssetsFor}'s reason.
    const open = this.viewTargetId;
    if (open === "") return;
    void this.findings.load(open);
    if (this.navItem === "findings" && this.findings.openId !== "")
      void this.findings.reload();
  }

  /**
   * Re-reads the target's observations when the record says one was recorded or a
   * positive's triage moved (round obev), or the operator took one's part in a connection
   * back: the rail's count on any screen, the Observations page — its list and its open
   * record — when it is open, and what was reached through hosts on an open Surface graph:
   * a connection arrives with its observation and changes with its triage, and a goal that
   * starts or stops reading another sees more or less of them. The same live path
   * as {@link #refreshFindingsFor}: the record frame, debounced by {@link OBSERVATIONS_REFRESH_MS},
   * once the history has arrived.
   */
  #refreshObservationsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (
      frame.origin !== "record" ||
      (frame.kind !== "observation.recorded" &&
        !frame.kind.startsWith("triage.") &&
        !frame.kind.startsWith("goal.reads.") &&
        !withdrawalFrame(frame) &&
        !optionFrame(frame))
    )
      return;
    if (this.#observationsRefresh !== undefined) return;
    this.#observationsRefresh = this.countdown.after(
      OBSERVATIONS_REFRESH_MS,
      () => {
        this.#observationsRefresh = undefined;
        if (this.viewTargetId !== targetId) return;
        void this.#refreshCountsQuietly(targetId);
        if (this.navItem === "observations") void this.observations.refresh();
        if (
          this.navItem === "surface" &&
          this.surfaceGraph.targetId === targetId
        )
          void this.surfaceGraph.reachedMoved();
        this.#refreshScopePage(targetId);
      },
    );
  }

  /**
   * Re-reads what counts the target's assets when the record says one was recorded or
   * imported, or the scope moved (round estate, UAT item 1): the rail's counts on any
   * screen — the Surface graph's assets, Scope's "not covered" — and, while the Surface
   * graph is the open page, its tree and assets: the scope filters' counts, each host's
   * asset count, the header's.
   *
   * The same live path as {@link #refreshObservationsFor}: the record frame, debounced by
   * {@link ASSETS_REFRESH_MS}, once the history has arrived. One read per burst, none on a
   * timer, and the graph's only while it is on screen — a graph left behind is read again
   * when it is next visited ({@link toSection}).
   */
  #refreshAssetsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (frame.origin !== "record") return;
    if (!assetFrame(frame) && !treeFrame(frame)) return;
    if (treeFrame(frame)) this.#treeMoved = true;
    if (this.#assetsRefresh !== undefined) return;
    this.#assetsRefresh = this.countdown.after(ASSETS_REFRESH_MS, () => {
      this.#assetsRefresh = undefined;
      // The target open now, not the one the frame was for: a frame for a target opened
      // inside this delay found the slot taken, and this one read is its answer too.
      const open = this.viewTargetId;
      const treeMoved = this.#treeMoved;
      this.#treeMoved = false;
      if (open === "") return;
      void this.#refreshCountsQuietly(open);
      // An entry can lift or set a limit, and one written elsewhere belongs on the page.
      this.#refreshScopePage(open);
      if (this.navItem !== "surface" || this.surfaceGraph.targetId !== open)
        return;
      if (treeMoved) void this.surfaceGraph.treeMoved();
      // An asset can also move a way in: one declared a gRPC method stands elsewhere now.
      else
        void this.surfaceGraph
          .assetsMoved()
          .then(() => this.surfaceGraph.reachedMoved());
    });
  }

  /**
   * Any record while the Event log is open (round obev): page 1 is read behind the rows on
   * screen, for the "N new events" pill. Nothing the operator is reading moves.
   */
  #refreshEventLogFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (frame.origin !== "record" || this.navItem !== "events") return;
    if (this.#eventLogRefresh !== undefined) return;
    this.#eventLogRefresh = this.countdown.after(GOALS_REFRESH_MS, () => {
      this.#eventLogRefresh = undefined;
      if (this.viewTargetId !== targetId || this.navItem !== "events") return;
      void this.eventLog.noteNew();
    });
  }

  /**
   * The rail's counts re-read without the "reading" state {@link refreshTarget} shows
   * between two targets: the same target's numbers, one newer. A failed read keeps the
   * counts it had.
   */
  async #refreshCountsQuietly(targetId: string): Promise<void> {
    if (this.viewTargetId !== targetId) return;
    const call = await this.client.target(this.serverUrl, targetId);
    if (this.viewTargetId !== targetId || call._tag !== "Ok") return;
    this.counts = call.value.counts;
  }

  /**
   * Opens one finding's page (A14, findings loop F6a), at its current revision or an old
   * one read-only: from the list, from a link, or from the address bar.
   */
  openFinding(findingId: string, revision?: number) {
    if (this.navItem !== "findings") this.toSection("findings");
    void this.findings.open(findingId, revision);
  }

  /** Opens one observation on its own page (A19, round obspage). */
  openObservation(observationId: string) {
    if (this.navItem !== "observations") this.toSection("observations");
    this.observations.openPage(observationId);
  }

  /** Back to the Findings list from a finding's page. */
  closeFinding() {
    this.findings.close();
    if (this.viewTargetId !== "") void this.findings.load(this.viewTargetId);
  }

  /**
   * Whether `frame` is a goal agent's `edit_goal` answering (round goaldef). Nothing is
   * recorded about an edit, so its own tool result is what says the goal changed. The tool is
   * read through the result's call (fix 1): Claude Code's result names no tool.
   */
  #savedGoalEdit(frame: LiveItem): boolean {
    return (
      frame.kind === "tool.result" &&
      toolNameOfResult(frame, this.liveItems) === "edit_goal"
    );
  }

  /** Whether `targetId`'s goals are on screen: its Goals list, or the title bar's open picker. */
  #goalsListShown(targetId: string): boolean {
    return (
      this.screen === "target" &&
      this.viewTargetId === targetId &&
      (this.goalPickerOpen ||
        (this.navItem === "goals" && this.openGoalId === ""))
    );
  }

  /** The title bar's goal picker. Its rows say what needs you, so opening it reads them again. */
  goalPickerOpen = $state(false);
  setGoalPicker(open: boolean) {
    if (open && !this.goalPickerOpen) void this.loadGoals(this.viewTargetId);
    this.goalPickerOpen = open;
  }

  /**
   * Re-reads the open goal when its status moved anywhere (slice 4b L4): a start, a pause,
   * a resume or an end made over the API or in another tab reaches an open chat's note
   * card and Overview, which read the goal's status, without a reload.
   *
   * Keyed on the item's kind and its `goalStatus` field, never on its headline: the
   * headline is display text, and matching it lost the first Start when that got its own
   * words (bug-forge A fix 1, M1). A pause or start of another goal re-reads nothing.
   */
  #refreshGoalStatusFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.openGoalId === "") return;
    // While the open goal winds down (slice 6d), a round that settles changes how many of
    // its agents are left, so the goal is read again then too. (An attempt settling already
    // re-reads it, with its intents.)
    const windingDown =
      this.openGoalView?.windDown != null &&
      frame.kind === "plan.round.settled";
    const edited =
      frame.goalId === this.openGoalId && this.#savedGoalEdit(frame);
    const moved =
      frame.kind === "goal.ended" ||
      frame.goalStatus?.goalId === this.openGoalId ||
      // YOLO mode went on or off (round yolo1): what waits, and what it says, moves with it.
      frame.goalYolo?.goalId === this.openGoalId ||
      windingDown ||
      edited;
    if (!moved) return;
    void this.refreshGoal(this.openGoalId);
    // Which Open intents start by themselves, and in what place, is the goal's status too
    // (round intentorder): a paused goal has none.
    void this.loadIntents(this.openGoalId);
    void this.loadPlannerChannels(this.openGoalId);
    // The briefing carries the title and how the goal ends (review 2, L1).
    if (edited) void this.loadGoalBriefing(this.openGoalId);
  }

  /**
   * Re-reads the open goal's briefing when something that is *in* it has changed.
   *
   * A narrower trigger than {@link #refreshIntentsFor}'s, and separate from it, because a
   * briefing is the one read here whose response is allowed to be hundreds of kilobytes:
   * it is re-read when an observation lands (the body grows) or when an intent appears,
   * goes or changes hands (the tail moves), and not for the rest. `goal.ended` is not
   * among them — a briefing carries no goal status, so ending one does not change its
   * text.
   *
   * Guarded on `liveCaughtUp` for the reason the intents refresh is: opening a target
   * replays its whole recent record, and a briefing read per historical observation would
   * be a request storm that says nothing one read at the end does not.
   */
  /**
   * Re-reads the open goal's rounds when a round record arrives.
   *
   * The narrowest trigger of the three: a round's own two records and nothing else. An
   * intent being added does not move a round row, and an observation certainly does not —
   * what they move is `intentsAdded`, which comes from the round's receipts and so changes
   * only when the round writes, which is a `plan.round.*` event's sibling rather than this
   * frame.
   *
   * **It re-reads what is in flight as well, and that is the point.** The settled record
   * is what takes a round out of the supervisor's map, so a panel that refreshed only the
   * rows would keep saying "a round has been planning this goal since…" after the round
   * had finished, with the button still disabled.
   *
   * Guarded on `liveCaughtUp` for {@link #refreshGoalBriefingFor}'s reason: opening a
   * target replays its whole recent record, and one read per historical round would be a
   * request storm that says nothing the last read does not.
   */
  #refreshPlanRoundsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.openGoalId === "") return;
    if (
      frame.kind !== "plan.round.started" &&
      frame.kind !== "plan.round.settled"
    ) {
      return;
    }
    void this.loadPlanRounds(this.openGoalId);
    void this.loadRunningRounds();
  }

  /**
   * Re-reads the open goal's planner questions and notes when one of their records arrives
   * (goal-loop slice 4b), or a round settles — a round's notes move from "this round" to
   * "the next" then. The goal itself is re-read too: an open question is in its count and
   * Needs attention, and the briefing lists both.
   */
  #refreshPlannerChannelsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.openGoalId === "") return;
    const channel =
      frame.kind === "plan.question.asked" ||
      frame.kind === "plan.question.answered" ||
      frame.kind === "plan.question.reopened" ||
      frame.kind === "plan.question.dismissed" ||
      frame.kind === "plan.note.sent" ||
      frame.kind === "plan.note.resolved";
    // A round takes its notes when it starts, and leaves the unresolved ones when it ends.
    if (
      !channel &&
      frame.kind !== "plan.round.started" &&
      frame.kind !== "plan.round.settled"
    )
      return;
    void this.loadPlannerChannels(this.openGoalId);
    if (channel) {
      void this.refreshGoal(this.openGoalId);
      void this.loadGoalBriefing(this.openGoalId);
      if (frame.kind === "plan.note.resolved")
        void this.loadPlanRounds(this.openGoalId);
    }
  }

  /**
   * Re-reads what was decided for the operator (round yolo1) when a record can have added a
   * decision or overruled one. A goal that never was in YOLO mode has none to read again.
   */
  #refreshDecisionsFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.openGoalId === "") return;
    if (
      this.openGoalView?.yolo === undefined &&
      this.yolo.decisions.length === 0 &&
      frame.goalYolo?.goalId !== this.openGoalId
    )
      return;
    if (
      frame.goalYolo !== undefined ||
      DECISION_KINDS.some((kind) => frame.kind.startsWith(kind))
    )
      void this.yolo.load(this.openGoalId);
  }

  #refreshGoalBriefingFor(targetId: string, frame: LiveItem) {
    if (!this.liveCaughtUp || this.viewTargetId !== targetId) return;
    if (this.openGoalId === "") return;
    if (
      frame.kind !== "observation.recorded" &&
      frame.kind !== "run.started" &&
      frame.kind !== "run.settled" &&
      frame.kind !== "intent.added" &&
      frame.kind !== "intent.abandoned" &&
      frame.kind !== "intent.released" &&
      // A round closed or withdrew one (round intentorder, review 1 L1).
      frame.kind !== "intent.chain" &&
      // The brief gives the run order (round intentorder).
      frame.kind !== "plan.order.set"
    ) {
      return;
    }
    void this.loadGoalBriefing(this.openGoalId);
  }

  /**
   * Puts the read transcript away, with the refusal and the loading flag that belong to it.
   *
   * Called by {@link toSection}, for the reason its comment gives, and by {@link reset}.
   * A read in flight is dropped by the same guard that drops an overtaken one —
   * {@link loadTranscript} re-checks {@link transcriptAttemptId} after its await — so
   * leaving a section mid-read cannot land a transcript on a screen that no longer asked
   * for it.
   */
  #closeTranscript() {
    this.attemptSendDetail = "";
    this.transcript = undefined;
    this.transcriptFloor = undefined;
    this.transcriptAttemptId = "";
    this.transcriptLoading = false;
    this.transcriptDetail = "";
  }

  /**
   * Reads one attempt's transcript: ours if the server kept one, the harness's if not.
   *
   * **An absent transcript is a success, not a failure.** The server answers `200` with
   * `source: "absent"` for an attempt nobody kept one for, because that is the normal end
   * state of anything old enough — harnesses delete their own after a while — and
   * `transcriptDetail` is reserved for a server that did not answer at all.
   */
  async loadTranscript(targetId: string, attemptId: string) {
    // Another attempt's refusal is not this one's (fix 1, N1).
    if (this.transcriptAttemptId !== attemptId) this.attemptSendDetail = "";
    this.transcriptAttemptId = attemptId;
    this.transcriptLoading = true;
    this.transcriptDetail = "";
    this.transcript = undefined;
    const floor = this.#activityHighWater();
    try {
      const call = await this.client.attemptNarration(
        this.serverUrl,
        targetId,
        attemptId,
      );
      // A second request may have overtaken this one. Whatever came back is about an
      // attempt that is no longer on screen, so it is dropped rather than shown.
      if (this.transcriptAttemptId !== attemptId) return;
      if (call._tag === "Unreachable") {
        this.transcriptDetail = "No server answered at this address.";
        return;
      }
      if (call._tag === "Refused") {
        const error = call.error;
        if (error._tag === "Unauthenticated") {
          this.signOut("expired");
          return;
        }
        this.transcriptDetail =
          "message" in error && typeof error.message === "string"
            ? error.message
            : "That transcript could not be read.";
        return;
      }
      this.transcript = call.value;
      this.transcriptFloor = floor;
      /*
       * The page lives under its goal (bug-forge C3, A12): the goal it ran under is opened,
       * on its Intents tab, unless it is open already — and the rail goes to Goals. An old
       * `/t/<t>/attempts/<a>` link lands here too, and its URL then becomes the attempt's
       * own under the goal.
       */
      const goalId = call.value.goalId;
      if (goalId !== "") {
        this.navItem = "goals";
        if (this.openGoalId !== goalId) {
          // `openGoal` puts away another goal's attempt page; this one is kept.
          this.openGoalId = goalId;
          this.openGoal(goalId, "intents");
        } else this.openGoalTab = "intents";
        // Read over its intent's own page (A20), the table behind keeps its rows as left.
        if (this.intentPageId === "") this.intentExpanded = call.value.intentId;
      }
    } finally {
      if (this.transcriptAttemptId === attemptId)
        this.transcriptLoading = false;
    }
  }

  /**
   * The worker composer's drafts on attempt pages (bug-forge C3, A12 W2): this tab's, one per
   * attempt (fix 1, N1), so a draft typed for one worker never shows in another's box.
   */
  attemptDrafts = $state<Record<string, string>>({});
  /** The open attempt page's draft. */
  get attemptDraft(): string {
    return this.attemptDrafts[this.transcriptAttemptId] ?? "";
  }
  set attemptDraft(value: string) {
    this.#setAttemptDraft(this.transcriptAttemptId, value);
  }
  #setAttemptDraft(attemptId: string, value: string) {
    if (attemptId === "") return;
    const drafts = { ...this.attemptDrafts };
    if (value === "") delete drafts[attemptId];
    else drafts[attemptId] = value;
    this.attemptDrafts = drafts;
  }

  /** A message to the worker is with the server. */
  attemptSending = $state(false);
  /** Why the last message to the worker was not sent, or `""`. */
  attemptSendDetail = $state("");

  /**
   * Sends the operator's message to the running worker of the open attempt page (A12 W2):
   * the server delivers it at the worker's next step and stores nothing of it. The words
   * come back on the live stream as the server takes them, and from the harness's own
   * transcript after a reload — this tab keeps no copy once it is sent.
   */
  async sendAttemptMessage(): Promise<void> {
    const attemptId = this.transcriptAttemptId;
    const targetId = this.viewTargetId;
    const message = this.attemptDraft.trim();
    if (attemptId === "" || targetId === "" || message === "") return;
    if (this.attemptSending) return;
    this.attemptSending = true;
    this.attemptSendDetail = "";
    try {
      const call = await this.client.messageAttempt(
        this.serverUrl,
        targetId,
        attemptId,
        message,
      );
      if (call._tag === "Ok") {
        // Sent: that attempt's draft goes, wherever the page is now.
        this.#setAttemptDraft(attemptId, "");
        return;
      }
      if (this.transcriptAttemptId !== attemptId) return;
      if (call._tag === "Unreachable") {
        this.attemptSendDetail =
          "No server answered at this address; the message was not sent.";
        return;
      }
      const error = call.error;
      if (error._tag === "Unauthenticated") {
        this.signOut("expired");
        return;
      }
      this.attemptSendDetail =
        "detail" in error && typeof error.detail === "string"
          ? `Not sent: ${error.detail}`
          : "message" in error && typeof error.message === "string"
            ? `Not sent: ${error.message}`
            : "The message was not sent.";
      // What the page shows of the attempt may be behind: read its intent again.
      if (this.openGoalId !== "") void this.loadIntents(this.openGoalId);
    } finally {
      this.attemptSending = false;
    }
  }

  toggleTheme() {
    this.theme = this.theme === "dark" ? "light" : "dark";
  }

  /**
   * Puts every field back where a fresh load leaves it, with the mock rows loaded.
   *
   * Only the scenario picker calls this. It is the one place the prototype's static data
   * is still used for the target rail, and it is used on purpose: a scenario reaches a UI
   * state without needing a server in that state.
   */
  reset() {
    this.screen = "connect";
    this.harnessesDeclared = false;
    this.password = "";
    this.connectError = "none";
    this.connectDetail = "";
    this.connecting = false;
    this.simulateDown = false;
    this.targets = initialTargets.map((t) => ({ ...t }));
    this.selectedId = "acme-corp";
    this.search = "";
    this.reconnecting = false;
    this.bannerDismissed = false;
    this.dialogOpen = false;
    this.createState = "idle";
    this.createDetail = "";
    this.duplicateOf = "";
    this.dialogPathError = "";
    // The Auto-load page and its import panel. A scenario that left a half-filled
    // link list or a settled import behind would show the next scenario somebody else's
    // receipt, which is the one thing the state picker must not do.
    this.importerOpen = false;
    this.importer.load("default");
    this.importerIndex = [];
    this.importerIndexTargetId = "";
    this.importerPhase = "form";
    this.importStarting = false;
    this.importStartDetail = "";
    this.folderPickerOpen = false;
    this.programLinks = [{ id: 1, url: "" }];
    this.#nextLinkId = 2;
    this.importerModel = undefined;
    this.importModelDetail = "";
    this.importModelNoHarness = false;
    this.pickedImportInstanceId = "";
    this.pickedImportModel = "";
    this.#pickFromMemory = false;
    this.importModelOptionsByModel = {};
    this.importPickerOpen = false;
    this.importModelQuery = "";
    this.stopWatchingImport();
    this.scopeImport = undefined;
    this.scopeImportId = "";
    this.scopeImportTargetId = "";
    this.scopeImportDetail = "";
    this.toast = "";
    this.#retireArrivalNote();
    this.navItem = "goals";
    this.#clearGoals();
    this.drawerHidden = false;
    this.liveExpanded = false;
    this.passwordVisible = false;
    this.viewTargetId = "";
    this.counts = undefined;
    this.viewState = "empty";
    this.viewDetail = "";
    this.requestedTargetId = "";
    this.requestedPath = "";
    this.replayPath = "";
    this.runIntentId = "";
    this.runFallback = null;
    this.starting = false;
    this.runDetail = "";
    /**
     * The live transcript goes, connection and all.
     *
     * The scenario picker's whole job is to reach a UI state without reproducing the
     * conditions that cause it, and `reset()` is the way back to the beginning of that —
     * which has to include the one piece of state here that owns an open socket. Leaving it
     * meant a reset that walked the screen back to Connect while a stream went on arriving
     * behind it, writing items for a target the picker had just replaced with a mock row.
     * The mock rows this method installs are not targets any server has heard of, so there
     * is nothing to re-watch and nothing is reopened.
     */
    this.#forgetLive();
    this.#closeTranscript();
  }
}

/**
 * Shortcuts to each state in the brief, for comparing them side by side.
 *
 * Kept, and kept working, now that the screens are wired: a scenario is still the fastest
 * way to look at two states next to each other, and several of these (an unavailable
 * target, a failed migration) need conditions it is tedious to reproduce on purpose. What
 * changed is that they are no longer the *only* way in — every state below is reachable
 * from a real server too, and the folder picker ones now list a real filesystem.
 */
export const scenarios: Scenario[] = [
  {
    id: "connect-idle",
    group: "A1 Connect",
    label: "Idle",
    apply: (a) => {
      a.reset();
    },
  },
  {
    id: "connect-password",
    group: "A1 Connect",
    label: "Wrong password",
    apply: (a) => {
      a.reset();
      a.connectError = "password";
    },
  },
  {
    id: "connect-unreachable",
    group: "A1 Connect",
    label: "Server unreachable",
    apply: (a) => {
      a.reset();
      a.connectError = "unreachable";
      a.simulateDown = true;
    },
  },
  {
    id: "connect-expired",
    group: "A1 Connect",
    label: "Session expired",
    apply: (a) => {
      a.reset();
      a.connectError = "expired";
    },
  },
  {
    id: "welcome-populated",
    group: "A2 Welcome",
    label: "Populated",
    apply: (a) => {
      a.reset();
      a.screen = "welcome";
    },
  },
  {
    id: "welcome-first-run",
    group: "A2 Welcome",
    label: "First run — no targets",
    apply: (a) => {
      a.reset();
      a.screen = "welcome";
      a.targets = [];
    },
  },
  {
    id: "welcome-missing",
    group: "A2 Welcome",
    label: "Unavailable target",
    apply: (a) => {
      a.reset();
      a.screen = "welcome";
      a.targets = a.targets.map((t) =>
        t.id === "internal-api" ? { ...t, status: "missing" as const } : t,
      );
      a.select("internal-api");
    },
  },
  {
    id: "welcome-no-results",
    group: "A2 Welcome",
    label: "Search with no results",
    apply: (a) => {
      a.reset();
      a.screen = "welcome";
      a.search = "xmlrpc";
    },
  },
  {
    id: "welcome-reconnecting",
    group: "A2 Welcome",
    label: "Reconnecting",
    apply: (a) => {
      a.reset();
      a.screen = "welcome";
      a.reconnecting = true;
    },
  },
  {
    id: "target-shell",
    group: "Level 2 shell",
    label: "Open target",
    apply: (a) => {
      a.reset();
      a.previewTarget("acme-corp");
    },
  },
  {
    id: "target-collapsed",
    group: "Level 2 shell",
    label: "Rail hidden",
    apply: (a) => {
      a.reset();
      a.previewTarget("acme-corp");
      a.drawerHidden = true;
    },
  },
  {
    id: "target-empty",
    group: "Level 2 shell",
    label: "Section with nothing in it",
    apply: (a) => {
      a.reset();
      a.previewTarget("acme-corp");
      a.navItem = "events";
    },
  },
  {
    id: "new-idle",
    group: "A3 New target",
    label: "Idle",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
    },
  },
  {
    id: "new-chosen",
    group: "A3 New target",
    label: "Folder selected",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      // A note for people, like the field: a pattern here would show the prototype
      // promising something the field has never parsed.
      a.dialogScope = "The local bit fixture, and nothing else.";
    },
  },
  {
    id: "new-creating",
    group: "A3 New target",
    label: "Creating",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = `${a.dialogRoot}/example`;
      a.dialogName = "example";
      a.createState = "creating";
    },
  },
  {
    id: "new-failed",
    group: "A3 New target",
    label: "Migration failed",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = `${a.dialogRoot}/example`;
      a.dialogName = "example";
      a.createState = "failed";
      a.createDetail =
        'migrate failed: Failed: Migration "1_delegation_memory_slice" failed';
    },
  },
  {
    id: "new-denied",
    group: "A3 New target",
    label: "Permission denied",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = `${a.dialogRoot}/locked`;
      a.dialogName = "locked";
      a.createState = "denied";
      a.createDetail = "the server has no permission to read that folder";
    },
  },
  {
    id: "new-unusable",
    group: "A3 New target",
    label: "Folder holds the fleet root",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = a.dialogRoot;
      a.dialogName = "bit-demo";
      a.createState = "unusable";
      // The server's sentence, verbatim: a prototype state showing wording the server no
      // longer sends is a state nobody can review.
      a.createDetail = `${a.dialogRoot} is ${a.dialogRoot}/.runtime/hunt/targets/bit-demo — the directory this server would record this target in — or one of the folders above it, so that directory would sit inside the very folder where this target's workers run. Every planner, goal and import session runs in a directory under ${a.dialogRoot}/.runtime/hunt/targets/bit-demo, and the policy gate refuses to install into one that sits inside the workspace, so the target could be created and then do nothing. Pick a folder that is neither ${a.dialogRoot}/.runtime/hunt/targets/bit-demo nor one of the folders above it — a folder elsewhere inside ${a.dialogRoot}/.runtime/hunt, such as ${a.dialogRoot}/.runtime/hunt/workspaces/bit-demo, is fine — or restart this server with HUNT_ROOT set outside the folder you want to use`;
    },
  },
  {
    id: "new-invalid-name",
    group: "A3 New target",
    label: "Name the server will not take",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = `${a.dialogRoot}/example`;
      a.dialogName = "###";
      a.createState = "invalid-name";
      a.createDetail =
        "A target's name becomes a directory name: it needs at least one letter or digit, and only a-z, 0-9, '-' and '_' are kept";
    },
  },
  {
    id: "new-duplicate",
    group: "A3 New target",
    label: "Already a target",
    apply: (a) => {
      a.reset();
      a.openNewTarget();
      a.dialogChosen = `${a.dialogRoot}/acme-corp`;
      a.dialogName = "acme-corp";
      a.createState = "duplicate";
      a.duplicateOf = "acme-corp";
      a.createDetail = `${a.dialogRoot}/acme-corp is already registered as 'acme-corp'`;
    },
  },
  ...(
    [
      ["importer-first", "D2 · New session, first on this target", "first"],
      ["importer-new", "D2 · New session, earlier ones exist", "default"],
      ["importer-awaiting", "D3 · Sent, not answered yet", "awaiting"],
      ["importer-streaming", "D3 · Mid-stream, a write in flight", "streaming"],
      ["importer-complete", "D4 · Multi-turn, correcting it", "complete"],
      ["importer-picker", "D5 · Session picker", "picker"],
      ["importer-reloaded", "Reloaded · harness still has it", "reloaded"],
      [
        "importer-forgotten",
        "Reloaded · harness no longer has it",
        "forgotten",
      ],
      ["importer-opening", "Opening an older session", "opening"],
    ] as const satisfies readonly (readonly [
      string,
      string,
      ImporterScenario,
    ])[]
  ).map(([id, label, state]): Scenario => ({
    id,
    group: "A6 Auto-load",
    label,
    apply: (a) => {
      a.reset();
      a.previewTarget("acme-corp");
      a.navItem = "assets";
      a.importerOpen = true;
      // There is no server to ask which harnesses are ready or which model an import would
      // run on, so the chip's picker is given declared ones.
      a.harnesses = mockHarnesses();
      a.harnessesDeclared = true;
      a.harnessesLoaded = true;
      a.importerModel = mockImporterModel();
      a.importer.load(state);
    },
  })),
  // Its own group: the A6 Auto-load nine are the importer page's states, and each of those
  // mounts the chat. These two are the Scope page that leads to it, with and without
  // entries: D1 draws the strip on both, and moves the primary button into the header once
  // there are entries.
  ...(
    [
      ["importer-strip", "D1 · Scope, an earlier session to continue", []],
      [
        "importer-strip-entries",
        "D1 · Scope with entries, the same strip",
        [
          ["in", "subtree", "acme.com", "imported"],
          ["in", "host", "api.acme.com", "imported"],
          ["out", "host", "status.acme.com", "operator"],
        ],
      ],
    ] as const
  ).map(([id, label, entries]): Scenario => ({
    id,
    group: "A6 Scope",
    label,
    apply: (a) => {
      a.reset();
      a.previewTarget("acme-corp");
      a.navItem = "assets";
      // The scope is declared: with no entries the strip sits under the empty state, with
      // some it sits under the lists.
      a.scope = {
        entries: entries.map(([effect, kind, value, source], index) => ({
          entryId: `ent_mock_${String(index)}`,
          effect,
          kind,
          value,
          source,
          note: null,
          createdAt: Date.now() - index * 60_000,
        })),
        hostLabels: [],
        assetLabels: [],
        promptBlock: null,
      };
      a.scopeTargetId = "acme-corp";
      a.scopeState = "ready";
      // What `GET .../importer-sessions` would answer, so the strip can be inspected without
      // a server that has run an import. "Continue that session" is only faithful against a
      // real session: it opens the page, which reads the harness listing and the model like
      // any other visit to it, and with no session to read them with the app signs out as it
      // does for every scenario that makes a call. The state picker's nine do not make one.
      a.importerIndex = mockImporterIndex(Date.now());
      a.importerIndexTargetId = "acme-corp";
      a.harnesses = mockHarnesses();
      a.harnessesDeclared = true;
      a.harnessesLoaded = true;
      a.importerModel = mockImporterModel();
    },
  })),
];

/**
 * What the operator's own Stop says when the goal agent's stop request, which they approved,
 * stopped the worker first (slice 6a fix 4, L4): their stop and its reason were not recorded.
 */
const alreadyStoppedSentence = (approvedAt: number): string =>
  `Already stopped at the goal agent's request (your approval ${dayText(approvedAt)}). Your own stop and its reason were not recorded.`;
