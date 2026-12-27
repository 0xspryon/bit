/**
 * The URL grammar: which resource the operator is looking at, as a path and back again.
 *
 * One operator wanting to bookmark a link and find the same page next week is the whole
 * requirement (`docs/superpowers/specs/2026-11-03-url-routing-design.md`). This module is
 * that design's D3: the **grammar alone**, with no opinion about navigation. Nothing here
 * imports `$app/navigation`, reads `location`, or touches history — the shell owns `goto`
 * and `popstate`, and `App` goes on knowing nothing about either, which is what keeps it a
 * plain class that a test or a second shell can construct with no router. The four
 * functions below are string and state work, so they are unit-testable without a DOM, and
 * that is where the round-trip and totality properties are pinned down.
 *
 * ## Place, not view
 *
 * A {@link Place} is *which resource* is on screen: target, section, record id. `App` has
 * well over two hundred `$state` fields and almost none of them belong in a URL — a filter
 * box, an open picker, a scroll offset are how you have arranged your look at a thing, not
 * which thing it is. A page's filter is the one deliberate exception — the Surface graph's
 * query, the Observations page's — and it is in the **query string** rather than the path
 * for exactly that reason: "uncovered assets on acme-corp" is worth coming back to, and a
 * query parameter can be added or dropped without touching the grammar the saved path is a
 * promise about.
 *
 * ## One state, one path
 *
 * {@link placeOf} is a function of the state, so every state has exactly one canonical
 * path. The grammar accepts more than it emits: `/t/acme-corp/goals` and
 * `/t/acme-corp/assets/estate` are real links an operator might type or an older build
 * might have written, and {@link parsePath} normalises them onto the canonical place rather
 * than carrying a second spelling of it through the union. The second is the Estate tab,
 * which was folded into the Surface graph (round estate): its address is the graph's now,
 * with the scope filter it carried as the graph's `scope:` filter. That is what makes
 * `parsePath(pathOf(p))` equal `p` for every `Place` — the aliases live on the input side
 * only.
 *
 * ## A link is a request, not an assertion
 *
 * {@link parsePath} is total. There is no parse error, no thrown `URIError`, no `undefined`
 * return: every string names *somewhere*, and a string that names nothing valid lands on
 * the nearest place that is — the target's own landing page for an unknown section, the
 * target list for an unknown root. A bookmark is a year-old guess about a URL scheme, and
 * the honest answer to a bad guess is the closest real page, not a stack trace.
 *
 * Whether the *resource* a well-formed path names still exists is a different question,
 * answered by the `App` methods {@link applyPlace} calls (design D5): a target the registry
 * does not hold, a goal id that is another target's, an importer session the harness has
 * let go. Each falls back to the nearest place that does exist and leaves its reason in
 * `App.arrivalNote`, which the shell renders. This module only decides what a string
 * means, and has no opinion about whether the thing it names is still there.
 */
import {
  DEFAULT_EVENT_PAGE_SIZE,
  DEFAULT_OBSERVATION_PAGE_SIZE,
  EVENT_GROUPS,
  EVENT_PAGE_SIZES,
  OBSERVATION_PAGE_SIZES,
  ObservationOutcomeFilter,
  parseEventGroups,
  type EventGroup,
} from "@bit/contracts";

import type { App } from "./app.svelte";

/**
 * The tabs of a goal's page (A9), each its own URL. Overview is the landing tab and has the
 * short path; every other tab is one more segment: `/t/<id>/goals/<goalId>/chat`.
 */
export const GOAL_TABS = [
  "overview",
  "chat",
  "planner",
  "intents",
  "briefing",
  "settings",
] as const;

export type GoalTab = (typeof GOAL_TABS)[number];

/** The tab a goal opens on, and what a path naming no tab (or an unknown one) means. */
export const DEFAULT_GOAL_TAB: GoalTab = "overview";

/**
 * Target settings' pages (A10), each its own URL: `/t/<id>/settings/goal-defaults`,
 * `/t/<id>/settings/agents` (the agent definitions folder, goal port slice F),
 * `/t/<id>/settings/briefs` (the briefs folder beside it, bug-forge E). Quotas joins
 * this list with the feature it configures (goal-loop slice 7) and stays off it until then.
 */
export const TARGET_SETTINGS_PAGES = [
  "goal-defaults",
  "agents",
  "briefs",
] as const;

export type TargetSettingsPage = (typeof TARGET_SETTINGS_PAGES)[number];

/** The page Target settings opens on, and what a path naming none (or an unknown one) means. */
export const DEFAULT_SETTINGS_PAGE: TargetSettingsPage = "goal-defaults";

/** Target settings' segment: `/t/<id>/settings/…`. */
const SETTINGS = "settings";

/**
 * Where an older build put the goal defaults page, under `goals` (H7): `/t/<id>/goals/defaults`.
 * Read as Target settings › Goal defaults and never written. It cannot collide with a goal:
 * the server mints goal ids as `goal_<…>`.
 */
const LEGACY_GOAL_DEFAULTS = "defaults";

/** The section Needs you took the place of (round needsyou): read as it, never written. */
const LEGACY_BLOCKERS = "blockers";

/**
 * The sections that are nothing but a section.
 *
 * Every nav id from `navGroups` except two. `settings` — the `navItem` the rail's footer
 * sets — is not here either: Target settings has pages of its own, so it is its own case in
 * {@link Place}.
 *
 * `goals` and `assets` are absent **on purpose**: both hold addressable records beneath
 * them, so they have their own cases in {@link Place} and `/t/x/goals` is a spelling of
 * {@link Place} `target` rather than a `section`. Keeping them out of this list is what
 * makes the type say so instead of a comment saying so.
 *
 * `place.test.ts` asserts that every id in `navItems` is covered by this list or by one of
 * those two cases, so a new rail item cannot quietly become unaddressable.
 */
export const PLAIN_SECTIONS = [
  // A target's facts (A11, findings loop F2): `/t/<id>/facts`.
  "facts",
  // A target's constraints (surface tree ST3b-2): `/t/<id>/constraints`.
  "constraints",
  "findings",
  // What waits for the operator (A21): `/t/<id>/needs-you`.
  "needs-you",
  "agent-sessions",
] as const;

export type PlainSection = (typeof PLAIN_SECTIONS)[number];

/**
 * The check sessions Agent sessions opens to read, as their address names them: a positive's
 * triage, and a report's two stages. The stage is in the path so that a page opened cold
 * names the right agent before its read answers.
 */
export const CHECK_SESSION_KINDS = [
  "triage",
  "report-triage",
  "report-review",
] as const;

export type CheckSessionKind = (typeof CHECK_SESSION_KINDS)[number];

/**
 * Where the app is, as the URL is able to say it.
 *
 * One case per row of the design's addressable inventory.
 *
 * The cases are named after the **resource**, not after the path. `scope` lives under
 * `/t/<id>/assets/...` because that is where older links find it, and `attempt`
 * lives under `/t/<id>/attempts/...` because the thing being linked to is the attempt — see
 * {@link ATTEMPTS} for the one place the grammar is not uniform.
 */
export type Place =
  /** Every target. The app's root, and where a link that means nothing lands. */
  | { readonly kind: "targets" }
  /**
   * One target, on the page opening it lands on.
   *
   * `/t/<id>` and not `/t/<id>/goals`, because the design's inventory says a target's own
   * path is the short one; the long one parses to this same place.
   */
  | { readonly kind: "target"; readonly targetId: string }
  | {
      readonly kind: "section";
      readonly targetId: string;
      readonly section: PlainSection;
      /**
       * On Constraints, the one rule the address opens (round savepause1), in the query
       * string: `…/constraints?constraint=<id>`. The page scrolls to it and marks it.
       */
      readonly constraint?: string | undefined;
      /** On Facts, the one fact the address opens: `…/facts?fact=<id>`. */
      readonly fact?: string | undefined;
    }
  | {
      readonly kind: "goal";
      readonly targetId: string;
      readonly goalId: string;
      /** Which of the goal page's tabs is showing. */
      readonly tab: GoalTab;
      /**
       * On the Intents tab, the intent whose details are open (slice 5b fix 1, L7), in the
       * query string: a link from Overview's Recent intent changes lands on it, and opening
       * another row replaces the entry rather than adding one.
       */
      readonly intent?: string | undefined;
      /**
       * With {@link intent}, one observation in its details to scroll to (goal port G2, G1
       * review N3): an asset's observation link lands on the observation, not on the top of
       * its intent. `…/intents?intent=<i>&observation=<o>`.
       */
      readonly observation?: string | undefined;
      /**
       * With {@link intent}, one attempt in its details to bring into view (bug-forge 7):
       * Agent sessions' worker row opens on its surface, the intent with the attempt in view.
       * `…/intents?intent=<i>&attempt=<a>`.
       */
      readonly attempt?: string | undefined;
      /**
       * On the Chat tab, the goal-agent session that is open (goal-loop slice 6a), in the
       * query string: `…/goals/<g>/chat?session=<id>`. Switching sessions replaces the entry.
       */
      readonly session?: string | undefined;
      /**
       * On the Planner tab, the round that is open (round plannerdrop), in the query string:
       * `…/goals/<g>/planner?round=<id>`. Another round replaces the entry, as a session does.
       */
      readonly round?: string | undefined;
    }
  /**
   * One intent on its own page (A20, round intentpage): `/t/<id>/goals/<g>/intents/<i>`. Its
   * attempts' transcripts are under it. The tab with one row unfolded is the goal's
   * `…/intents?intent=<i>`.
   */
  | {
      readonly kind: "intent";
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId: string;
    }
  /**
   * One finding's page (A14, findings loop F6a): `/t/<id>/findings/<F-n>`, and an old
   * revision open read-only as `?revision=<n>`. The Findings list is the plain section.
   */
  | {
      readonly kind: "finding";
      readonly targetId: string;
      readonly findingId: string;
      readonly revision?: number | undefined;
    }
  /**
   * One check session, open to read (A7 E9, E10): `/t/<id>/agent-sessions/<kind>/<run>`.
   * The Agent sessions list is the plain section.
   */
  | {
      readonly kind: "checkSession";
      readonly targetId: string;
      readonly check: CheckSessionKind;
      readonly runId: string;
    }
  /** Target settings, on one of its pages (A10). */
  | {
      readonly kind: "targetSettings";
      readonly targetId: string;
      readonly page: TargetSettingsPage;
      /**
       * On Agents, the definition open read-only (A10 T5): `…/settings/agents/<name>`.
       * Absent or "" for the list.
       */
      readonly agent?: string | undefined;
      /** On Briefs, the brief open read-only (A10 B4): `…/settings/briefs/<moment>`. */
      readonly brief?: string | undefined;
    }
  /**
   * The Surface graph page (SGP): `/t/<id>/surface`, with the goal it reads (a goal id, or
   * `whole` for the whole target), the filter query and the open node in the query string,
   * so a copied link and a reload restore all three. None of them is a resource that can be
   * missing: a goal the target does not hold reads as its default goal, a node the tree does
   * not hold opens nothing. Instead of a node, what was reached through a host can be open,
   * by its id (round contexts3); the page says so when it holds no such one.
   */
  | {
      readonly kind: "surface";
      readonly targetId: string;
      readonly goal?: string | undefined;
      readonly query?: string | undefined;
      readonly node?: string | undefined;
      readonly reached?: string | undefined;
    }
  | { readonly kind: "scope"; readonly targetId: string }
  /**
   * The Observations page (A17, round obev): `/t/<id>/observations`, with its search,
   * outcome, goal, page and page size, and the observation open in the panel, in the query
   * string — `?q=&outcome=&goal=&page=&size=&o=`. A default is never written.
   */
  | ObservationsPlace
  /**
   * One observation on its own page (A19, round obspage): `/t/<id>/observations/<obs>`. The
   * list, with one open in its panel, is {@link ObservationsPlace}.
   */
  | {
      readonly kind: "observation";
      readonly targetId: string;
      readonly observationId: string;
    }
  /**
   * The Event log (A18, round obev): `/t/<id>/events`, with its search, kind groups, page and
   * page size in the query string — `?q=&kinds=planner,attempts&page=&size=`.
   */
  | EventsPlace
  /** The Auto-load page on one of the importer's sessions: the AI asset chat. */
  | {
      readonly kind: "chat";
      readonly targetId: string;
      readonly sessionId: string;
    }
  /**
   * The Auto-load page on its empty session, before a first message gives it an id (U8):
   * `/t/<id>/assets/chat`. A place of its own rather than the Scope page it sits on, so
   * opening the importer, "Start a new session", a reload and Back all keep the operator on
   * the importer. It names no session — there is none yet — so a reload opens an empty one.
   */
  | { readonly kind: "newChat"; readonly targetId: string }
  /**
   * One attempt's worker transcript (bug-forge C3, A12 W1): under its goal and intent,
   * `/t/<id>/goals/<goal>/intents/<intent>/attempts/<attempt>`, on the goal's Intents tab.
   * Without a goal and an intent it is the older `/t/<id>/attempts/<attempt>`, read and
   * never written once the attempt's goal is known: the page then takes its own path.
   */
  | {
      readonly kind: "attempt";
      readonly targetId: string;
      readonly attemptId: string;
      readonly goalId?: string | undefined;
      readonly intentId?: string | undefined;
    };

export interface ObservationsPlace {
  readonly kind: "observations";
  readonly targetId: string;
  readonly q?: string | undefined;
  readonly outcome?: ObservationOutcomeFilter | undefined;
  readonly goal?: string | undefined;
  /** From 2; page 1 is the absent form. */
  readonly page?: number | undefined;
  /** Anything but the default 25. */
  readonly pageSize?: number | undefined;
  readonly open?: string | undefined;
}

export interface EventsPlace {
  readonly kind: "events";
  readonly targetId: string;
  readonly q?: string | undefined;
  /** In menu order; absent for all kinds. */
  readonly groups?: readonly EventGroup[] | undefined;
  readonly page?: number | undefined;
  /** Anything but the default 50. */
  readonly pageSize?: number | undefined;
}

/** The target prefix. One letter, because it is in every path this app will ever write. */
const TARGET = "t";

/**
 * The second segment that is not a section (design decision 1).
 *
 * An attempt transcript is `/t/<id>/attempts/<attemptId>`: the resource is named, not the
 * rail it is reached through. The consequence is that this one second segment is a resource
 * collection where every other is a nav id. One documented exception is the price of a path
 * that does not misname what it points at.
 */
const ATTEMPTS = "attempts";

/** The query parameter the Estate tab's scope filter travelled in; still read, never written. */
const FILTER_PARAM = "filter";

/** The query parameter the Intents tab's open intent travels in (slice 5b fix 1, L7). */
const INTENT_PARAM = "intent";
/** An old revision of a finding, open read-only (findings loop F6a). */
const REVISION_PARAM = "revision";
const OBSERVATION_PARAM = "observation";
/** An attempt to bring into view on the open intent (bug-forge 7). */
const ATTEMPT_PARAM = "attempt";
/** The Chat tab's open goal-agent session (goal-loop slice 6a). */
const SESSION_PARAM = "session";
/** The Planner tab's open round (round plannerdrop). */
const ROUND_PARAM = "round";

/** The one rule open on Constraints, and the one fact open on Facts (round savepause1). */
const CONSTRAINT_PARAM = "constraint";
const FACT_PARAM = "fact";
/** The Surface graph's segment and its three parameters (SGP). */
const SURFACE = "surface";
const SURFACE_GOAL_PARAM = "goal";
const SURFACE_QUERY_PARAM = "q";
const SURFACE_NODE_PARAM = "node";
const SURFACE_REACHED_PARAM = "reached";
/** The Observations page's segment and parameters (round obev). */
const OBSERVATIONS = "observations";
const EVENTS = "events";
const AGENT_SESSIONS = "agent-sessions";
const Q_PARAM = "q";
const OUTCOME_PARAM = "outcome";
const GOAL_PARAM = "goal";
const PAGE_PARAM = "page";
const SIZE_PARAM = "size";
const OPEN_PARAM = "o";
const KINDS_PARAM = "kinds";

/**
 * The Estate tab's `?filter=` values, as the Surface graph's query says them (round
 * estate). `all`, a misspelling or none at all is the graph with no scope filter.
 */
const ESTATE_FILTER_QUERY: ReadonlyMap<string, string> = new Map([
  ["in", "scope:in"],
  ["out", "scope:excluded"],
  ["uncovered", "scope:uncovered"],
]);

const TARGETS: Place = { kind: "targets" };

/**
 * What {@link applyPlace} answers for a place it reached without asking anything.
 *
 * One shared resolved promise rather than a fresh one per call: these cases are pure state
 * writes, and the promise exists only so the caller has one shape to await. Written as an
 * explicit return rather than by making {@link applyPlace} `async`, so that the guarantee
 * the route depends on — every state write a place implies has already happened when the
 * function returns — is visible in the body instead of resting on the reader knowing where
 * an `async` function's first suspension is.
 */
const SETTLED: Promise<void> = Promise.resolve();

/** Drops an answer the caller of {@link applyPlace} has no use for. */
const IGNORED = (): void => undefined;

/**
 * Reads the place out of the state.
 *
 * Only ever reads. The URL follows the state and never the other way about, which is the
 * discipline the route keeps — `routes/[...place]/+page.svelte`, where this function is
 * what the address bar is written from — and the reason it gives: two writers for one fact
 * race each other on every click.
 *
 * Connect, the target rail and the New target page are all the target list here. Connect is
 * a gate rather than a place — it is what is shown while the app does not yet know whether
 * it is signed in — and a half-filled form is view state by design D1. Neither is something
 * to bookmark, so neither gets a path of its own, and `placeOf(new App())` is the root.
 */
export const placeOf = (app: App): Place => {
  if (app.screen !== "target") return TARGETS;
  const targetId = app.viewTargetId;
  // `viewTargetId` rather than `selectedId`: it is the target whose data is on screen, and
  // `openTarget` is the only place it moves. Empty means nothing is open yet, which is the
  // list however the screen got here.
  if (targetId === "") return TARGETS;

  if (app.navItem === SETTINGS) {
    return {
      kind: "targetSettings",
      targetId,
      page: app.targetSettingsPage,
      ...(app.targetSettingsPage === "agents" && app.openAgentName !== ""
        ? { agent: app.openAgentName }
        : {}),
      ...(app.targetSettingsPage === "briefs" && app.openBriefMoment !== ""
        ? { brief: app.openBriefMoment }
        : {}),
    };
  }

  // An attempt's page, under its goal (bug-forge C3, A12): its own path once its intent is
  // known — until then, the older one, which the read lands on.
  if (app.attemptPageOpen) {
    const intentId = app.transcriptIntentId;
    return intentId === ""
      ? { kind: "attempt", targetId, attemptId: app.transcriptAttemptId }
      : {
          kind: "attempt",
          targetId,
          attemptId: app.transcriptAttemptId,
          goalId: app.openGoalId,
          intentId,
        };
  }

  // An intent's own page (A20). Its attempt's transcript, above, is one level below it.
  if (app.intentPageOpen)
    return {
      kind: "intent",
      targetId,
      goalId: app.openGoalId,
      intentId: app.intentPageId,
    };

  if (app.navItem === "goals") {
    return app.openGoalId === ""
      ? { kind: "target", targetId }
      : {
          kind: "goal",
          targetId,
          goalId: app.openGoalId,
          tab: app.openGoalTab,
          ...(app.openGoalTab === "intents" && app.intentExpanded !== ""
            ? { intent: app.intentExpanded }
            : {}),
          ...(app.openGoalTab === "chat" && app.goalSessionId !== undefined
            ? { session: app.goalSessionId }
            : {}),
          ...(app.openGoalTab === "planner" && app.openRoundId !== ""
            ? { round: app.openRoundId }
            : {}),
        };
  }

  if (app.navItem === "assets") {
    if (app.importerOpen) {
      const sessionId = chatSessionOf(app);
      return sessionId === ""
        ? { kind: "newChat", targetId }
        : { kind: "chat", targetId, sessionId };
    }
    return { kind: "scope", targetId };
  }

  // A finding's page (A14, findings loop F6a); the list is the plain section below.
  if (app.navItem === "findings" && app.findings.openId !== "") {
    return {
      kind: "finding",
      targetId,
      findingId: app.findings.openId,
      ...(app.findings.openRevision === undefined
        ? {}
        : { revision: app.findings.openRevision }),
    };
  }

  // An open check session (A7 E9, E10); the list is the plain section below.
  if (app.navItem === AGENT_SESSIONS) {
    const open = app.checkSessionOpen;
    if (open !== undefined) return { kind: "checkSession", targetId, ...open };
  }

  // The Surface graph (SGP): its goal, query and open node.
  if (app.navItem === SURFACE) {
    const graph = app.surfaceGraph;
    return {
      kind: "surface",
      targetId,
      ...(graph.goal === "" ? {} : { goal: graph.goal }),
      ...(graph.query.trim() === "" ? {} : { query: graph.query }),
      ...(graph.selected === "" ? {} : { node: graph.selected }),
      ...(graph.selectedReached === ""
        ? {}
        : { reached: graph.selectedReached }),
    };
  }

  // The Observations page (round obev): its filters, page and open record.
  if (app.navItem === OBSERVATIONS) {
    const page = app.observations;
    if (page.ownPage)
      return { kind: "observation", targetId, observationId: page.openId };
    return {
      ...observationListPlace(app),
      ...(page.openId === "" ? {} : { open: page.openId }),
    };
  }

  // The Event log (round obev): its search, kind groups and page.
  if (app.navItem === EVENTS) {
    const log = app.eventLog;
    return {
      kind: "events",
      targetId,
      ...(log.q.trim() === "" ? {} : { q: log.q }),
      ...(log.groups.length === 0 ? {} : { groups: log.groups }),
      ...(log.page > 1 ? { page: log.page } : {}),
      ...(log.pageSize === DEFAULT_EVENT_PAGE_SIZE
        ? {}
        : { pageSize: log.pageSize }),
    };
  }

  const section = PLAIN_SECTIONS.find((known) => known === app.navItem);
  // A `navItem` this grammar does not know is the target's landing page rather than a
  // guess: better a link that lands one level out than a path that cannot be read back.
  return section === undefined
    ? { kind: "target", targetId }
    : section === "constraints" && app.constraints.openId !== ""
      ? constraintPlace(targetId, app.constraints.openId)
      : section === "facts" && app.facts.openId !== ""
        ? factPlace(targetId, app.facts.openId)
        : { kind: "section", targetId, section };
};

/** One rule on the Constraints page: the page opens on it, marked. */
export const constraintPlace = (
  targetId: string,
  constraintId: string,
): Place => ({
  kind: "section",
  targetId,
  section: "constraints",
  constraint: constraintId,
});

/** One fact on the Facts page: the page opens on it, marked. */
export const factPlace = (targetId: string, factId: string): Place => ({
  kind: "section",
  targetId,
  section: "facts",
  fact: factId,
});

/** The open goal's Intents tab as it stands behind an intent's or an attempt's page. */
export const intentListPlace = (app: App): Place => ({
  kind: "goal",
  targetId: app.viewTargetId,
  goalId: app.openGoalId,
  tab: "intents",
  ...(app.intentExpanded === "" ? {} : { intent: app.intentExpanded }),
});

/** The Observations list as it stands, its filters and page, with nothing open. */
export const observationListPlace = (app: App): ObservationsPlace => {
  const page = app.observations;
  return {
    kind: "observations",
    targetId: app.viewTargetId,
    ...(page.q.trim() === "" ? {} : { q: page.q }),
    ...(page.outcome === "" ? {} : { outcome: page.outcome }),
    ...(page.goal === "" ? {} : { goal: page.goal }),
    ...(page.page > 1 ? { page: page.page } : {}),
    ...(page.pageSize === DEFAULT_OBSERVATION_PAGE_SIZE
      ? {}
      : { pageSize: page.pageSize }),
  };
};

/**
 * The session id the Auto-load page is addressable by, or `""`.
 *
 * Only a session the **server lists** has one. The empty session the page opens with is
 * minted here and known to nothing else, so there is no id a link could carry and nothing
 * for one to restore; a path naming it would be a promise this app cannot keep. In that
 * state the place is {@link Place}'s `newChat` — the importer on an empty session — which
 * is where a reload or a Back honestly lands (U8).
 */
const chatSessionOf = (app: App): string => {
  if (!app.importerOpen) return "";
  const current = app.importer.current;
  return current?.indexed === true ? current.id : "";
};

/**
 * Formats a place as a path, with a query string where the place has one.
 *
 * Every id is percent-encoded segment by segment, because an id is server data and nothing
 * promises it holds no slash. The section names are closed sets of plain words and are
 * written as they are.
 */
export const pathOf = (place: Place): string => {
  if (place.kind === "targets") return "/";
  const target = `/${TARGET}/${segment(place.targetId)}`;
  switch (place.kind) {
    case "target":
      return target;
    case "section": {
      const one =
        place.section === "constraints" && (place.constraint ?? "") !== ""
          ? `?${CONSTRAINT_PARAM}=${encodeURIComponent(place.constraint ?? "")}`
          : place.section === "facts" && (place.fact ?? "") !== ""
            ? `?${FACT_PARAM}=${encodeURIComponent(place.fact ?? "")}`
            : "";
      return `${target}/${place.section}${one}`;
    }
    case "finding":
      return `${target}/findings/${segment(place.findingId)}${
        place.revision === undefined
          ? ""
          : `?${REVISION_PARAM}=${String(place.revision)}`
      }`;
    case "checkSession":
      return `${target}/${AGENT_SESSIONS}/${place.check}/${segment(place.runId)}`;
    case "goal":
      return place.tab === DEFAULT_GOAL_TAB
        ? `${target}/goals/${segment(place.goalId)}`
        : `${target}/goals/${segment(place.goalId)}/${place.tab}${
            place.tab === "intents" &&
            place.intent !== undefined &&
            place.intent !== ""
              ? `?${INTENT_PARAM}=${encodeURIComponent(place.intent)}${
                  place.observation !== undefined && place.observation !== ""
                    ? `&${OBSERVATION_PARAM}=${encodeURIComponent(place.observation)}`
                    : ""
                }${
                  place.attempt !== undefined && place.attempt !== ""
                    ? `&${ATTEMPT_PARAM}=${encodeURIComponent(place.attempt)}`
                    : ""
                }`
              : place.tab === "chat" &&
                  place.session !== undefined &&
                  place.session !== ""
                ? `?${SESSION_PARAM}=${encodeURIComponent(place.session)}`
                : place.tab === "planner" &&
                    place.round !== undefined &&
                    place.round !== ""
                  ? `?${ROUND_PARAM}=${encodeURIComponent(place.round)}`
                  : ""
          }`;
    case "intent":
      return `${target}/goals/${segment(place.goalId)}/intents/${segment(place.intentId)}`;
    case "targetSettings":
      return place.page === "agents" &&
        place.agent !== undefined &&
        place.agent !== ""
        ? `${target}/${SETTINGS}/${place.page}/${segment(place.agent)}`
        : place.page === "briefs" &&
            place.brief !== undefined &&
            place.brief !== ""
          ? `${target}/${SETTINGS}/${place.page}/${segment(place.brief)}`
          : `${target}/${SETTINGS}/${place.page}`;
    case "surface": {
      const params = new URLSearchParams();
      if (place.goal !== undefined && place.goal !== "")
        params.set(SURFACE_GOAL_PARAM, place.goal);
      if (place.query !== undefined && place.query !== "")
        params.set(SURFACE_QUERY_PARAM, place.query);
      if (place.node !== undefined && place.node !== "")
        params.set(SURFACE_NODE_PARAM, place.node);
      if (place.reached !== undefined && place.reached !== "")
        params.set(SURFACE_REACHED_PARAM, place.reached);
      const search = params.toString();
      return `${target}/${SURFACE}${search === "" ? "" : `?${search}`}`;
    }
    case "observation":
      return `${target}/${OBSERVATIONS}/${segment(place.observationId)}`;
    case "observations": {
      const params = new URLSearchParams();
      if (place.q !== undefined && place.q !== "") params.set(Q_PARAM, place.q);
      if (place.outcome !== undefined) params.set(OUTCOME_PARAM, place.outcome);
      if (place.goal !== undefined && place.goal !== "")
        params.set(GOAL_PARAM, place.goal);
      if (place.page !== undefined && place.page > 1)
        params.set(PAGE_PARAM, String(place.page));
      if (place.pageSize !== undefined)
        params.set(SIZE_PARAM, String(place.pageSize));
      if (place.open !== undefined && place.open !== "")
        params.set(OPEN_PARAM, place.open);
      const search = params.toString();
      return `${target}/${OBSERVATIONS}${search === "" ? "" : `?${search}`}`;
    }
    case "events": {
      const params = new URLSearchParams();
      if (place.q !== undefined && place.q !== "") params.set(Q_PARAM, place.q);
      if (place.groups !== undefined && place.groups.length > 0)
        params.set(KINDS_PARAM, place.groups.join(","));
      if (place.page !== undefined && place.page > 1)
        params.set(PAGE_PARAM, String(place.page));
      if (place.pageSize !== undefined)
        params.set(SIZE_PARAM, String(place.pageSize));
      const search = params.toString();
      return `${target}/${EVENTS}${search === "" ? "" : `?${search}`}`;
    }
    case "scope":
      return `${target}/assets/scope`;
    case "chat":
      return `${target}/assets/chat/${segment(place.sessionId)}`;
    case "newChat":
      return `${target}/assets/chat`;
    case "attempt":
      return place.goalId !== undefined &&
        place.goalId !== "" &&
        place.intentId !== undefined &&
        place.intentId !== ""
        ? `${target}/goals/${segment(place.goalId)}/intents/${segment(place.intentId)}/${ATTEMPTS}/${segment(place.attemptId)}`
        : `${target}/${ATTEMPTS}/${segment(place.attemptId)}`;
  }
};

/**
 * Reads a path as a place. Total: it has no failure mode and never throws.
 *
 * Takes what `location.pathname + location.search` gives, and tolerates more than that: a
 * fragment, a missing leading slash, a trailing one, doubled separators, an empty string.
 * Anything it cannot place lands on the nearest place that exists, and "nearest" means one
 * level out rather than the root — an unknown section on a known target is still that
 * target, and the operator asked about the target.
 */
export const parsePath = (path: string): Place => {
  const [beforeHash = ""] = path.split("#");
  const [pathname = "", query = ""] = beforeHash.split("?");
  // Empty segments dropped, which is every variant of too many slashes at once.
  const parts = pathname
    .split("/")
    .filter((part) => part !== "")
    .map(decodeSegment);

  if (parts[0] !== TARGET) return TARGETS;
  const targetId = parts[1] ?? "";
  if (targetId === "") return TARGETS;
  const second = parts[2];
  if (second === undefined) return { kind: "target", targetId };
  const third = parts[3] ?? "";

  if (second === "goals") {
    if (third === "") return { kind: "target", targetId };
    if (third === LEGACY_GOAL_DEFAULTS) {
      return {
        kind: "targetSettings",
        targetId,
        page: "goal-defaults",
      };
    }
    // An attempt's page under its goal and intent (bug-forge C3, A12).
    if (
      parts[4] === "intents" &&
      (parts[5] ?? "") !== "" &&
      parts[6] === ATTEMPTS &&
      (parts[7] ?? "") !== ""
    ) {
      return {
        kind: "attempt",
        targetId,
        attemptId: parts[7] ?? "",
        goalId: third,
        intentId: parts[5] ?? "",
      };
    }
    // The intent's own page (A20); anything else after its id is one level out, too.
    if (parts[4] === "intents" && (parts[5] ?? "") !== "") {
      return {
        kind: "intent",
        targetId,
        goalId: third,
        intentId: parts[5] ?? "",
      };
    }
    // A tab this app does not have is the goal on its landing tab: one level out.
    const tab =
      GOAL_TABS.find((known) => known === parts[4]) ?? DEFAULT_GOAL_TAB;
    const intent =
      tab === "intents"
        ? (new URLSearchParams(query).get(INTENT_PARAM) ?? "")
        : "";
    const observation =
      intent === ""
        ? ""
        : (new URLSearchParams(query).get(OBSERVATION_PARAM) ?? "");
    const attempt =
      intent === ""
        ? ""
        : (new URLSearchParams(query).get(ATTEMPT_PARAM) ?? "");
    const session =
      tab === "chat"
        ? (new URLSearchParams(query).get(SESSION_PARAM) ?? "")
        : "";
    const round =
      tab === "planner"
        ? (new URLSearchParams(query).get(ROUND_PARAM) ?? "")
        : "";
    return {
      kind: "goal",
      targetId,
      goalId: third,
      tab,
      ...(intent === "" ? {} : { intent }),
      ...(observation === "" ? {} : { observation }),
      ...(attempt === "" ? {} : { attempt }),
      ...(session === "" ? {} : { session }),
      ...(round === "" ? {} : { round }),
    };
  }

  if (second === "assets") {
    if (third === "scope") return { kind: "scope", targetId };
    if (third === "chat") {
      const sessionId = parts[4] ?? "";
      // A chat with no session named is the importer on an empty session (U8): what
      // opening the importer, or "Start a new session", writes.
      return sessionId === ""
        ? { kind: "newChat", targetId }
        : { kind: "chat", targetId, sessionId };
    }
    // Everything else under `assets` was the Estate tab — `/assets`, `/assets/estate`,
    // with or without its `?filter=` — and that tab is the Surface graph now (round
    // estate): the old address lands there, on the scope filter it named.
    const asked = ESTATE_FILTER_QUERY.get(
      new URLSearchParams(query).get(FILTER_PARAM) ?? "",
    );
    return {
      kind: "surface",
      targetId,
      ...(asked === undefined ? {} : { query: asked }),
    };
  }

  if (second === SETTINGS) {
    // No page named, or one this build does not have: the page Target settings opens on.
    const page =
      TARGET_SETTINGS_PAGES.find((known) => known === third) ??
      DEFAULT_SETTINGS_PAGE;
    // Under Agents, a definition's read-only view (A10 T5); anything under another page is
    // the page itself.
    const agent = page === "agents" ? (parts[4] ?? "") : "";
    // Under Briefs, a brief's read-only view (A10 B4).
    const brief = page === "briefs" ? (parts[4] ?? "") : "";
    return agent !== ""
      ? { kind: "targetSettings", targetId, page, agent }
      : brief !== ""
        ? { kind: "targetSettings", targetId, page, brief }
        : { kind: "targetSettings", targetId, page };
  }

  // A finding's page (A14, findings loop F6a); no id is the list.
  if (second === "findings" && third !== "") {
    const asked = new URLSearchParams(query).get(REVISION_PARAM) ?? "";
    // A revision that is not a whole number from 1 is the finding as it is: one level out.
    const revision = /^[1-9]\d{0,8}$/u.test(asked) ? Number(asked) : undefined;
    return {
      kind: "finding",
      targetId,
      findingId: third,
      ...(revision === undefined ? {} : { revision }),
    };
  }

  // A check session (A7 E9, E10); an unknown kind or no run is the list.
  if (second === AGENT_SESSIONS) {
    const check = CHECK_SESSION_KINDS.find((known) => known === third);
    const runId = parts[4] ?? "";
    if (check !== undefined && runId !== "")
      return { kind: "checkSession", targetId, check, runId };
  }

  if (second === SURFACE) {
    const params = new URLSearchParams(query);
    const goal = params.get(SURFACE_GOAL_PARAM) ?? "";
    const asked = params.get(SURFACE_QUERY_PARAM) ?? "";
    const node = params.get(SURFACE_NODE_PARAM) ?? "";
    // One of the two is open, never both: a node wins.
    const reached =
      node === "" ? (params.get(SURFACE_REACHED_PARAM) ?? "") : "";
    return {
      kind: "surface",
      targetId,
      ...(goal === "" ? {} : { goal }),
      ...(asked === "" ? {} : { query: asked }),
      ...(node === "" ? {} : { node }),
      ...(reached === "" ? {} : { reached }),
    };
  }

  // One observation's own page (A19); no id is the list.
  if (second === OBSERVATIONS && third !== "")
    return { kind: "observation", targetId, observationId: third };
  if (second === OBSERVATIONS) return observationsPlaceOf(targetId, query);
  if (second === EVENTS) return eventsPlaceOf(targetId, query);

  if (second === ATTEMPTS) {
    // The collection has no page of its own (the Workers section that once listed them is
    // gone, round obev): one level out, the target.
    return third === ""
      ? { kind: "target", targetId }
      : { kind: "attempt", targetId, attemptId: third };
  }

  const section = PLAIN_SECTIONS.find(
    (known) => known === (second === LEGACY_BLOCKERS ? "needs-you" : second),
  );
  if (section === undefined) return { kind: "target", targetId };
  const asked = new URLSearchParams(query);
  const constraint = asked.get(CONSTRAINT_PARAM) ?? "";
  const fact = asked.get(FACT_PARAM) ?? "";
  if (section === "constraints" && constraint !== "")
    return constraintPlace(targetId, constraint);
  if (section === "facts" && fact !== "") return factPlace(targetId, fact);
  return { kind: "section", targetId, section };
};

/** A page number from 2 the query asks for, or none: page 1 and nonsense are the first. */
const pageParam = (asked: string | null): number | undefined =>
  asked !== null && /^[1-9]\d{0,6}$/u.test(asked) && asked !== "1"
    ? Number(asked)
    : undefined;

/** A page size the page offers other than its default, or none. */
const sizeParam = (
  asked: string | null,
  sizes: readonly number[],
  fallback: number,
): number | undefined => {
  const size = sizes.find((each) => String(each) === asked);
  return size === undefined || size === fallback ? undefined : size;
};

const OUTCOMES = ObservationOutcomeFilter.literals;

/** The Observations page a query string asks for; anything it cannot read is the default. */
const observationsPlaceOf = (
  targetId: string,
  query: string,
): ObservationsPlace => {
  const params = new URLSearchParams(query);
  const q = params.get(Q_PARAM) ?? "";
  const outcome = OUTCOMES.find((known) => known === params.get(OUTCOME_PARAM));
  const goal = params.get(GOAL_PARAM) ?? "";
  const page = pageParam(params.get(PAGE_PARAM));
  const pageSize = sizeParam(
    params.get(SIZE_PARAM),
    OBSERVATION_PAGE_SIZES,
    DEFAULT_OBSERVATION_PAGE_SIZE,
  );
  const open = params.get(OPEN_PARAM) ?? "";
  return {
    kind: "observations",
    targetId,
    ...(q === "" ? {} : { q }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(goal === "" ? {} : { goal }),
    ...(page === undefined ? {} : { page }),
    ...(pageSize === undefined ? {} : { pageSize }),
    ...(open === "" ? {} : { open }),
  };
};

/** The Event log a query string asks for. */
const eventsPlaceOf = (targetId: string, query: string): EventsPlace => {
  const params = new URLSearchParams(query);
  const q = params.get(Q_PARAM) ?? "";
  const groups = parseEventGroups(params.get(KINDS_PARAM) ?? undefined);
  const page = pageParam(params.get(PAGE_PARAM));
  const pageSize = sizeParam(
    params.get(SIZE_PARAM),
    EVENT_PAGE_SIZES,
    DEFAULT_EVENT_PAGE_SIZE,
  );
  return {
    kind: "events",
    targetId,
    ...(q === "" ? {} : { q }),
    // Every group is all kinds, as none is: the absent form.
    ...(groups.length === 0 || groups.length === EVENT_GROUPS.length
      ? {}
      : { groups }),
    ...(page === undefined ? {} : { page }),
    ...(pageSize === undefined ? {} : { pageSize }),
  };
};

const segment = (value: string): string => encodeURIComponent(value);

/**
 * One path segment, decoded, or the segment as written if it cannot be.
 *
 * `decodeURIComponent` throws `URIError` on a stray `%` — `/t/100%` is a URL a human can
 * type and a link rot can produce — and this module has no failure mode to put that in. The
 * raw text is the best remaining guess at what was meant, and it will simply name no target
 * the server holds, which is design D5's problem rather than a parse error.
 */
const decodeSegment = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * Puts the app in a place, by calling the methods that go there.
 *
 * Nothing new is written here: `App` is already shaped for this, because every way into a
 * resource is a method that takes an id and reads everything from it — down to the one that
 * re-reads the importer's index before it can select a session by id. This only calls them,
 * and the order is the hierarchy — outermost first — because `openTarget` resets `navItem`
 * to `goals` and would undo a section set before it.
 *
 * **It is a transition from anywhere, not just from a cold start**, which is what history
 * navigation needs of it: each case sets everything its place implies rather than trusting
 * what the last place left behind. The one thing it does not redo is entering a target it
 * is already in — `openTarget` reopens the database, re-reads the counts and reconnects the
 * live feed, and pressing Back between two sections of one target is not a reason to do any
 * of that.
 *
 * **Still fire-and-forget, and now it says when it has finished.** The screen arrives first
 * and the reads land behind it: every state write a place *implies* happens synchronously,
 * before this returns, so a caller that ignores the promise behaves exactly as it did
 * before. The promise is for the one caller that has to know — S4's history reader. Three
 * places are reached across a round trip rather than in one call: `openImporterSession`
 * reads the importer's index first, `loadTranscript` reads the transcript, and since S5 a
 * goal is confirmed to exist after it is opened. So between the call and the answer the app
 * stands either on the page *above* the place that was asked for, or on a page that may
 * turn out not to exist. Neither is somewhere the operator went, and the route must not
 * write either into the address bar: doing so used to be an invisible flicker, and once a
 * write can push it becomes a junk history entry per deep link. So the route suppresses
 * reflection until this settles, which is a bound the server sets rather than a timer.
 */
export const applyPlace = (app: App, place: Place): Promise<void> => {
  if (place.kind === "targets") {
    app.toAllTargets();
    return SETTLED;
  }

  const { targetId } = place;
  if (app.screen !== "target" || app.viewTargetId !== targetId) {
    app.openTarget(targetId);
  }

  switch (place.kind) {
    case "target":
      // `openTarget` has already landed on Goals, but this is also the way *back* to the
      // goal list from a goal that is open, and `toSection` is what closes one.
      app.toSection("goals");
      return SETTLED;
    case "section":
      app.toSection(place.section);
      // After it: going to the section by itself opens no one rule or fact.
      if (place.section === "constraints")
        app.constraints.openId = place.constraint ?? "";
      if (place.section === "facts") app.facts.openId = place.fact ?? "";
      return SETTLED;
    case "finding":
      // Already on it, at that revision: nothing to do (a Back between two revisions is not).
      if (
        app.navItem === "findings" &&
        app.findings.openId === place.findingId &&
        app.findings.openRevision === place.revision
      )
        return SETTLED;
      app.openFinding(place.findingId, place.revision);
      return SETTLED;
    case "checkSession": {
      const open = app.checkSessionOpen;
      if (
        app.navItem !== AGENT_SESSIONS ||
        open?.runId !== place.runId ||
        open.check !== place.check
      )
        app.showCheckSession(place.check, place.runId);
      return SETTLED;
    }
    case "targetSettings":
      if (app.navItem !== SETTINGS || app.targetSettingsPage !== place.page) {
        app.openTargetSettings(place.page);
      }
      if (place.page === "agents" && app.openAgentName !== (place.agent ?? ""))
        app.openAgent(place.agent ?? "");
      if (
        place.page === "briefs" &&
        app.openBriefMoment !== (place.brief ?? "")
      )
        app.openBrief(place.brief ?? "");
      return SETTLED;
    case "goal":
      // Another tab of the goal already open is a tab change and nothing more: reopening
      // it would re-read every panel and drop the conversation this tab holds, which a
      // Back between two tabs of one goal must not do.
      if (app.navItem === "goals" && app.openGoalId === place.goalId) {
        // `showGoalTab`, which also puts an attempt's page away (bug-forge C3): the Intents
        // tab's own link, from an attempt of it, is the list again.
        app.showGoalTab(place.tab);
        if (
          place.intent !== undefined &&
          (app.intentExpanded !== place.intent ||
            place.observation !== undefined ||
            place.attempt !== undefined)
        )
          app.showIntent(place.intent, place.observation, place.attempt);
        if (place.session !== undefined && app.goalSessionId !== place.session)
          app.openGoalSession(place.session);
        if (place.round !== undefined) app.openRound(place.round);
        return SETTLED;
      }
      app.toSection("goals");
      app.openGoal(place.goalId, place.tab, place.session);
      // A link to one intent (slice 5b fix 1, L7): shown once the list is read.
      if (place.intent !== undefined)
        app.showIntent(place.intent, place.observation, place.attempt);
      if (place.round !== undefined) app.openRound(place.round);
      /*
       * Opened at once and confirmed behind it (design D5). `openGoal` is optimistic — it
       * shows the row it has and lets the reads replace it — which is right for a click,
       * where the row was on screen a moment ago, and not enough for a link, where the id
       * may be a year old or another target's. `confirmOpenGoal` asks the server and falls
       * back to the goal list with a sentence if the answer is `GoalNotFound`.
       *
       * So this is the third place reached across a round trip, and the reason it matters is
       * the route's: until the answer lands, the app is standing on a goal page that may
       * turn out not to exist, and a reflection of *that* would push a history entry for a
       * place the operator never reached. The promise is what the route waits out.
       */
      return app.confirmOpenGoal(place.goalId);
    case "intent":
      // The goal already open is a page change and nothing more, as a tab of it is above.
      if (app.navItem === "goals" && app.openGoalId === place.goalId) {
        if (!app.intentPageOpen || app.intentPageId !== place.intentId)
          app.openIntentPage(place.intentId);
        return SETTLED;
      }
      app.toSection("goals");
      app.openGoal(place.goalId, "intents");
      app.openIntentPage(place.intentId);
      return app.confirmOpenGoal(place.goalId);
    case "surface":
      if (app.navItem !== SURFACE) app.toSection(SURFACE);
      app.surfaceGraph.arrive(targetId, {
        goal: place.goal,
        query: place.query,
        node: place.node,
        reached: place.reached,
      });
      return SETTLED;
    case "observation":
      // Already on it: nothing to do.
      if (
        app.navItem !== OBSERVATIONS ||
        !app.observations.ownPage ||
        app.observations.openId !== place.observationId
      )
        app.openObservation(place.observationId);
      return SETTLED;
    case "observations":
      if (app.navItem !== OBSERVATIONS) app.toSection(OBSERVATIONS);
      app.observations.arrive(targetId, {
        q: place.q,
        outcome: place.outcome,
        goal: place.goal,
        page: place.page,
        pageSize: place.pageSize,
        open: place.open,
      });
      return SETTLED;
    case "events":
      if (app.navItem !== EVENTS) app.toSection(EVENTS);
      app.eventLog.arrive(targetId, {
        q: place.q,
        groups: place.groups,
        page: place.page,
        pageSize: place.pageSize,
      });
      return SETTLED;
    case "scope":
      app.toSection("assets");
      return SETTLED;
    case "chat":
      /*
       * `openImporterSession` rather than `toSection("assets")` and `openImporter`, which
       * is the pair the hierarchy suggests and which does not work: `openImporter` selects
       * a session only if the importer's own index already holds it, and on a cold load
       * that index has not been read yet — so the id would be dropped and the page would
       * open on its empty session. This method is the one that reads the index first,
       * re-checks, and goes to Assets itself.
       *
       * It is the method this grammar was written for, and since S3 it is no longer a
       * stopgap for a link that could not be made: the Agent sessions row is an `<a href>`
       * carrying this very path, and its click applies this place through this function. One
       * description of where a chat row leads, whether it is followed here or cold-loaded in
       * a second tab.
       *
       * It reads `viewTargetId`, which `openTarget` above has already set, so the order
       * still holds. The page arrives and the conversation follows the read — and this is
       * one of the two cases whose answer the returned promise carries, because the Assets
       * section is entered *after* the index comes back, so until then the app is on the
       * target's Goals page and not on this chat.
       *
       * A session the index no longer lists is design D5's third case, and the method
       * answers it: the rail goes to the target's Agent sessions list — the page that says
       * which conversations the target does have — and `App.arrivalNote` carries the
       * sentence, which the shell renders above whatever screen the arrival reached. The
       * note used to go to the Agent sessions banner alone, so an arrival by URL was told
       * nothing; S5 moved it and this case needs no special handling for it.
       */
      return app.openImporterSession(place.sessionId).then(IGNORED);
    case "newChat":
      /*
       * The importer on an empty session (U8). Already on the importer with an empty session
       * on screen — a Back from the session a first message opened — is that session kept,
       * draft and all, rather than a second blank one; anywhere else opens the page fresh,
       * as the Scope page's "Auto-load…" does.
       */
      if (app.importerOpen && app.viewTargetId === place.targetId) {
        app.importer.start();
        return SETTLED;
      }
      app.toSection("assets");
      app.openImporter();
      return SETTLED;
    case "attempt":
      /*
       * The worker transcript under its goal (bug-forge C3, A12 W1). Already on it: nothing
       * to do. Otherwise the goal opens on its Intents tab — when the path names it — and
       * the read opens the attempt's page; an older `/attempts/<id>` link has no goal, so
       * the read opens it once the server names the goal. The route waits for the read, so
       * the path written after is the attempt's own.
       */
      if (
        app.attemptPageOpen &&
        app.transcriptAttemptId === place.attemptId &&
        (place.goalId === undefined || place.goalId === app.openGoalId)
      )
        return SETTLED;
      // Of the goal already open: read over what is on its Intents tab — the table, or the
      // intent's own page (A20) — which is there again when the transcript is left.
      if (app.navItem === "goals" && place.goalId === app.openGoalId) {
        app.openGoalTab = "intents";
        return app.loadTranscript(targetId, place.attemptId);
      }
      app.toSection("goals");
      if (place.goalId !== undefined && place.goalId !== "")
        app.openGoal(place.goalId, "intents");
      return app.loadTranscript(targetId, place.attemptId);
  }
};
