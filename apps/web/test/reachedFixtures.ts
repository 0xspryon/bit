/** The board's example (A24): two hosts, and what was reached through each. */
import type {
  ContextPermissionView,
  OptionSetView,
  RecordedOption,
  SurfaceContextView,
  SurfaceContextsView,
  SurfaceNodeView,
  WayInObservationView,
  WayInView,
} from "@bit/contracts";

export const LAB = "lab.example:443";
export const SHOP = "shop.example:443";
export const PREVIEWS = `POST ${LAB}/api/previews`;
export const SHOP_OUT = `GET ${LAB}/shop/out`;
export const USERS = `GET ${LAB}/api/users/{id}`;
export const STATUS = `GET ${SHOP}/status`;

const node = (
  nodeId: string,
  parentId: string | null,
  path: string,
): SurfaceNodeView => ({
  nodeId,
  parentId,
  path,
  level: parentId === null ? "host" : "operation",
  protocol: parentId === null ? null : "rest",
  key: parentId === null ? path : path.slice(0, path.indexOf(" ")),
  depth: parentId === null ? 0 : 1,
  template: false,
  inferredTemplate: false,
  members: [],
  assets: 1,
  observations: 0,
  assetsBelow: 1,
  observationsBelow: 0,
});

export const REACHED_TREE: SurfaceNodeView[] = [
  node("n_lab", null, LAB),
  node("n_previews", "n_lab", PREVIEWS),
  node("n_out", "n_lab", SHOP_OUT),
  node("n_users", "n_lab", USERS),
  node("n_shop", null, SHOP),
  node("n_status", "n_shop", STATUS),
];

export const seen = (
  sequence: number,
  over: Partial<WayInObservationView> = {},
): WayInObservationView => ({
  observationId: `obs_${String(sequence)}`,
  sequence,
  claim: `Claim ${String(sequence)}.`,
  goalId: "goal_1",
  goalTitle: "Solve this lab.",
  recordedAt: Date.now() - sequence * 60_000,
  shows: "reached",
  waiting: false,
  dismissed: null,
  withdrawn: null,
  ...over,
});

export const way = (
  relationshipId: string,
  from: WayInView["from"],
  over: Partial<WayInView> = {},
): WayInView => ({
  relationshipId,
  from,
  status: "observed",
  observations: [seen(1)],
  ...over,
});

/** What agents may do with one of them: it follows the target, unless a test says so. */
export const may = (
  over: Partial<ContextPermissionView> = {},
): ContextPermissionView => ({
  own: null,
  holds: "report_only",
  because: "target",
  history: [],
  ...over,
});

/** An option set by the operator on a page, or by the goal agent with their words. */
export const setBy = (
  option: RecordedOption | null,
  minutesAgo: number,
  words?: string,
): OptionSetView => ({
  option,
  setBy:
    words === undefined
      ? { by: "operator" }
      : {
          by: "goal_agent",
          goalId: "goal_1",
          goalSessionId: "gs_1",
          words,
        },
  setAt: Date.now() - minutesAgo * 60_000,
});

export const thing = (
  contextId: string,
  name: string,
  over: Partial<SurfaceContextView> = {},
): SurfaceContextView => ({
  contextId,
  kind: "internal_service",
  name,
  address: null,
  behind: { path: LAB },
  status: "suspected",
  impact: "unknown",
  reached: [],
  waysIn: [way(`rel_${contextId}`, { path: USERS }, { status: "suspected" })],
  permission: may(),
  ...over,
});

export const PRINT_ROOM = thing("ctx_print", "print room", {
  address: "127.0.0.1:4310",
  status: "observed",
  impact: "demonstrated",
  reached: ["GET /tags/{id}"],
  permission: may({
    own: "full_access",
    holds: "full_access",
    because: "own",
    history: [
      setBy(
        "full_access",
        2,
        "You can read the print room, but only what this test needs.",
      ),
    ],
  }),
  waysIn: [
    way(
      "rel_previews",
      { path: PREVIEWS },
      {
        observations: [
          seen(75),
          seen(64, { shows: "impact", waiting: true }),
          seen(61, {
            dismissed: { decidedBy: "triager", reason: "Same page twice." },
          }),
        ],
      },
    ),
    way(
      "rel_out",
      { path: SHOP_OUT },
      {
        status: "unproven",
        observations: [
          seen(58, {
            withdrawn: { at: Date.now() - 3_600_000, reason: "It was a copy." },
          }),
        ],
      },
    ),
  ],
});

/** Behind the print room: its way in is that service, which has no endpoint of its own. */
export const DATABASE = thing("ctx_db", "database", {
  address: "127.0.0.1:5432",
  behind: { contextId: "ctx_print" },
  waysIn: [way("rel_db", { contextId: "ctx_print" }, { status: "suspected" })],
});

export const REACHED: readonly SurfaceContextView[] = [
  PRINT_ROOM,
  DATABASE,
  thing("ctx_backend", "backend"),
  thing("ctx_files", "app files", {
    kind: "file_server",
    status: "observed",
    impact: "demonstrated",
    waysIn: [way("rel_files", { path: SHOP_OUT })],
  }),
  thing("ctx_board", "status board", {
    address: "10.0.0.12:8080",
    behind: { path: SHOP },
    status: "disputed",
    impact: "disputed",
    waysIn: [way("rel_board", { path: STATUS }, { status: "disputed" })],
  }),
  thing("ctx_mail", "mail relay", {
    address: "10.0.0.25:25",
    behind: { path: SHOP },
    status: "not reached",
    waysIn: [way("rel_mail", { path: STATUS }, { status: "not reached" })],
  }),
  /** Another goal's: this one may read none of its observations. */
  thing("ctx_images", "image store", {
    kind: "file_server",
    behind: { path: SHOP },
    status: null,
    impact: null,
    waysIn: [
      way("rel_images", { path: STATUS }, { status: null, observations: [] }),
    ],
  }),
];

export const viewOf = (
  goalId: string | null,
  contexts: readonly SurfaceContextView[] = REACHED,
  target: SurfaceContextsView["target"] = {
    option: "report_only",
    lastSet: null,
  },
): SurfaceContextsView => ({ goalId, contexts: [...contexts], target });
