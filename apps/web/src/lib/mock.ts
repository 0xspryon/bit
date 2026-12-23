/**
 * Static data for the Flow A prototype.
 *
 * What is left here is what has no server behind it yet: the Level 2 navigation, and the rows the state picker loads — including the two goals its
 * open target shows, since a scenario has no server to read real ones from.
 *
 * The target rail is **not** fed from here any more: `app.svelte.ts` fills it from
 * `GET /api/v1/targets`. The rows below survive only because the state picker loads
 * them, which is how it reaches a UI state without a server in that state. The folder
 * tree that used to live here is gone — the New target dialog lists the real filesystem
 * through `GET /api/v1/folders`, server-side and bounded by a configured root, because
 * the browser never reads the filesystem.
 */

import type { GoalView, TargetCounts } from "@bit/contracts";

/**
 * Counts for the state picker's open target.
 *
 * The hunt view's header reads real numbers from the server. A scenario has no server, so
 * it needs some, and these are deliberately the same ones the prototype's Level 2
 * navigation shows — a picker that disagreed with itself would be worse than one that is
 * visibly a prototype. Nothing outside `scenarios` reads this.
 */
export const previewCounts: TargetCounts = {
  goals: 2,
  intents: 6,
  attempts: 8,
  unsettledAttempts: 1,
  observations: 148,
  assets: 37,
  uncoveredAssets: 4,
  events: 212,
  waitingConstraints: 0,
  findingsNeedYou: 0,
};

/**
 * The goals the state picker's open target shows.
 *
 * A scenario has no server, so the Goals page cannot read any, and left alone it would sit
 * at "reading" for ever. These are declared instead, and there are as many as
 * {@link previewCounts} says there are (two), for the reason that object's own comment
 * gives: a picker that disagreed with itself would be worse than one that is visibly a
 * prototype. One is open and one is ended, so both states of the page can be compared
 * without a server in either. Called with the target's id so the rows belong to it.
 */
export const previewGoals = (targetId: string): GoalView[] => [
  {
    goalId: "goal_preview_open",
    targetId,
    title:
      "Find out whether the login limiter can be bypassed, and on which routes.",
    status: "running",
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    endedBy: null,
    endReason: null,
    endedInRound: null,
    endsOnFinding: true,
    counts: { intents: 4, attempts: 5, observations: 90 },
    intentStatus: {
      proposed: 0,
      open: 2,
      claimed: 1,
      completedPositive: 0,
      completedInconclusive: 0,
      completedNegative: 1,
      closedByPlanner: 0,
      rejected: 0,
    },
    pinned: false,
    attention: { needed: false, reasons: [] },
    openPlannerQuestions: 0,
    pendingCriticalActions: 0,
    unknownOutcomes: 0,
    updatedAt: 1_700_000_000_000,
    windDown: null,
  },
  {
    goalId: "goal_preview_met",
    targetId,
    title: "Map the unauthenticated surface of the API.",
    status: "completed_met",
    createdAt: 1_699_000_000_000,
    startedAt: 1_699_000_000_000,
    endedAt: 1_699_500_000_000,
    endedBy: "operator",
    endReason: "Every route is listed.",
    endedInRound: null,
    endsOnFinding: true,
    counts: { intents: 2, attempts: 3, observations: 58 },
    intentStatus: {
      proposed: 0,
      open: 0,
      claimed: 0,
      completedPositive: 1,
      completedInconclusive: 0,
      completedNegative: 1,
      closedByPlanner: 0,
      rejected: 0,
    },
    pinned: false,
    attention: { needed: false, reasons: [] },
    openPlannerQuestions: 0,
    pendingCriticalActions: 0,
    unknownOutcomes: 0,
    updatedAt: 1_699_500_000_000,
    windDown: null,
  },
];

export type TargetStatus = "ready" | "missing" | "migrating" | "failed";

export interface Target {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly scope: string;
  readonly lastActivity: string;
  status: TargetStatus;
  /**
   * The server's own words for the state this row is in.
   *
   * Present on a row that came from the registry, absent on the picker's static rows.
   * The rail has one `missing` state for every reason a target cannot be opened, and
   * this is where the reason is kept so the screen can show it instead of guessing.
   */
  readonly detail?: string;
}

export const initialTargets: Target[] = [
  {
    id: "acme-corp",
    name: "acme-corp",
    path: "~/hunts/acme-corp",
    scope: "*.acme-corp.test",
    lastActivity: "2m",
    status: "ready",
  },
  {
    id: "internal-api",
    name: "internal-api",
    path: "~/hunts/internal-api",
    scope: "api.internal.test",
    lastActivity: "7m",
    status: "ready",
  },
  {
    id: "scratch",
    name: "scratch",
    path: "~/hunts/scratch",
    scope: "localhost:8080",
    lastActivity: "6d",
    status: "ready",
  },
];

export const START_COMMAND = "bun run dev --filter @bit/server";

/* ── Level 2 navigation ──────────────────────────────────────────────────── */

export interface NavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  /**
   * How many placeholder rows an undesigned section renders.
   *
   * **Not a count, and never shown as one.** It was `count`, and the rail read it as a
   * fallback whenever the real figure was unavailable — so a brand-new target with an
   * empty database showed a placeholder count beside every undesigned section in its rail.
   * Invented numbers on an empty target are worse than no numbers: they put every real
   * figure beside them in doubt. The rail now shows only counts it has read
   * (`App.navCount`), and this stays what it always was — how many grey rows
   * `Target.svelte` draws on a page that says "Placeholder content" on it.
   */
  readonly placeholderRows?: number;
  /** Only Blockers demands attention; Findings' count is muted (findings loop F6a). */
  readonly attention?: boolean;
}

/**
 * The rail, trimmed to the things being investigated.
 *
 * Ten items rather than fifteen (Evidence and Workers went in round obev): Policy, Quota and Notifications are configuration and
 * live under Settings, and Traffic and Reports wait for the flows that design them. Settings
 * and Help are the rail's footer, not entries here.
 */
export const navGroups: ReadonlyArray<{
  readonly label: string;
  readonly items: readonly NavItem[];
}> = [
  {
    label: "Investigation",
    items: [
      // Goals, the Surface graph, Observations and Scope are driven by real rows and
      // render their own pages, so they have no placeholder rows either.
      { id: "goals", label: "Goals", icon: "goals" },
      // The target's surface tree for one goal or the whole target (SGP): right after Goals,
      // with the count of assets recorded on it (round estate: the Estate tab's rows are
      // this page's now).
      { id: "surface", label: "Surface graph", icon: "surface" },
      // What every agent on the target is told (A11, findings loop F2): right after Goals,
      // with no count: only the operator writes one, so nothing waits there.
      { id: "facts", label: "Facts", icon: "facts" },
      // The rules agents are given per node of the surface tree (surface tree ST3b-2):
      // beside Facts, with the count of those that wait for the operator.
      { id: "constraints", label: "Constraints", icon: "constraints" },
      // What finding intents confirmed (A13, findings loop F6a): a real page, with a muted
      // count of findings whose report needs the operator; one behind its finding is not.
      { id: "findings", label: "Findings", icon: "findings" },
      { id: "observations", label: "Observations", icon: "observations" },
      // The scope rules (round estate): the Assets page without its Estate tab, which the
      // Surface graph took in. Its id and its address stay `assets`, so older links land.
      // Its count is the assets nothing covers, drawn as a dashed badge.
      { id: "assets", label: "Scope", icon: "assets" },
    ],
  },
  {
    label: "Operations",
    items: [
      // Before Blockers (A7 E6): how the machinery is behaving, next to the other thing
      // that can need the operator. Workers was here until round obev removed it.
      { id: "agent-sessions", label: "Agent sessions", icon: "agent-sessions" },
      {
        id: "blockers",
        label: "Blockers",
        icon: "blockers",
        placeholderRows: 1,
        attention: true,
      },
      { id: "events", label: "Event log", icon: "events" },
    ],
  },
];

/** Every rail item, flat, for the places that look one up by id. */
export const navItems: readonly NavItem[] = navGroups.flatMap((g) => g.items);
