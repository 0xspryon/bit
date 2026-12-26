/**
 * The surface tree's reads (surface tree ST2): what is recorded on a node, what is recorded
 * on its ancestors, and the tree's skeleton.
 *
 * - `read_node_observations(path, since?)` — the observations recorded on that node only.
 * - `read_ancestor_observations(path, depth?, since?)` — the observations recorded on the
 *   node's ancestors themselves, to the host or `depth` nodes up; never on an ancestor's
 *   other descendants.
 * - `read_surface(path?, depth?, after?)` — the skeleton: one line per node with its
 *   counts. The goal agent's and every planner stage's: a briefing's API structure prints
 *   only the part of the tree its goal has something on (ST2 review 1, L1), and this lists
 *   the rest — 150 lines of it a call (ST2 review 2, F2). A listing of more than one level
 *   never shows a level in part: one that does not fit is a line that counts it
 *   (`structureListing`). `read_surface(path, depth 1)` is one level, and the one listing
 *   that pages: `after` is the last path of the page before (`structurePage`; surface tree
 *   ST3a). The hosts are listed whole and not paged — the known limitation written up at
 *   `STRUCTURE_MAX_LINES` in `briefing/goalBriefing.ts`.
 *
 * One implementation for every role that has them — a worker, a planner stage of either
 * kind, the goal agent — because what a node holds does not depend on who asks. What does
 * is the **goal**: a read answers with the caller's own goal's observations (a worker's is
 * its intent's), and with no other goal's.
 *
 * ## The cursor is the reader's
 *
 * Each read answers `total` (what the nodes read hold), `new_since_cursor` (how many of
 * those are newer than `since`), `returned` (how many lines this answer carries) and
 * `cursor` — the newest returned observation's `sequence`. The agent passes that back as
 * `since` and gets only what was recorded after it. **The server keeps nothing per
 * reader**: an agent that lost its cursor (a compaction) reads without one and gets the
 * whole node, which is correct.
 *
 * A read returns at most {@link NODE_READ_MAX} lines, the oldest first, and when more
 * remain its `next` says how many, that they are the newer ones, and the exact call for
 * them (ST5 F3: readers that stopped at the first page missed the node's newest work).
 *
 * ## Lines, not records
 *
 * An observation is returned as the one line the planner's briefing names it by
 * (`goalObservationReads`): outcome, actors, the worker's result line, its flow, what
 * supersedes it — and, beside it, the start of its interpretation (Follow-ups G, ST5b F2):
 * a result line reports a symptom ("400 unknown operation"), and what explains it is in
 * another observation's interpretation, which a worker that reads only lines never opened.
 * `read_observation(observation_id)` gives one in full.
 *
 * ## The tree, never an event
 *
 * A path resolves against the tree as it stands (`surface_nodes`), an asset's raw path to
 * the node the asset hangs on. An `asset.recorded` event's `node` is where the asset went
 * when it was recorded, which a merge, a split or a gRPC declaration has since changed.
 */
import { isNullWord, optionalNone } from "@bit/contracts";
import { neutraliseTag } from "@bit/prompts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import {
  NODE_LINE_INTERPRETATION_MAX,
  STRUCTURE_MAX_LINES,
  goalObservationReads,
  structureListing,
  structurePage,
} from "../briefing/goalBriefing";
import { contextLines, readContexts } from "../briefing/contexts";
import {
  pathHost,
  type CallerContext,
  type ObservationStore,
} from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { McpInvocation } from "./invocation";
import { LINKED_GOAL_LINE } from "../briefing/readable";
import { morePageLine } from "./paging";

/** How many lines one read returns at most; the rest come with the next cursor. */
export const NODE_READ_MAX = 100;

/**
 * Why a surface read was refused. `unknown_path` carries the nearest paths that exist;
 * nothing was read in any case.
 */
export class SurfaceReadRefused extends Schema.TaggedError<SurfaceReadRefused>()(
  "SurfaceReadRefused",
  {
    reason: Schema.Literals([
      "unknown_path",
      "invalid",
      "unauthorized",
      "unavailable",
    ]),
    detail: Schema.String,
    /** The nearest node paths that exist, for `unknown_path`; empty otherwise. */
    nearest: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

const refused = (
  reason: SurfaceReadRefused["reason"],
  detail: string,
  nearest: readonly string[] = [],
) => new SurfaceReadRefused({ reason, detail, nearest: [...nearest] });

/* ── The tools ───────────────────────────────────────────────────────────────── */

const PATH_DESCRIPTION =
  "A node's path, exactly as bit prints it: a host (shop.test:8080), a path under it (shop.test:8080/api/orders), an operation (GET shop.test:8080/api/orders/{id}). An asset's own raw path (GET shop.test:8080/api/orders/101) names the node it hangs on.";

/**
 * A number an agent may send as a number, as digits in a string, or not at all: absent,
 * null and the word "null" are none (the optional-nulls rule). Anything else — a fraction,
 * a boolean, a list — is refused by the handler in a sentence, where a decoder refusal
 * could not say what to send (ST2 review 1, N3). Hence the `Unknown` beside the two forms
 * the tool advertises: the decoder passes whatever was sent and {@link countOf} answers it,
 * as `worker_skills` does on the creation tools.
 */
export const optionalCount = (description: string) =>
  optionalNone(Schema.Union([Schema.Int, Schema.String, Schema.Unknown]), {
    description,
  });

const SINCE_DESCRIPTION =
  "The cursor an earlier read of this same path returned. Only observations recorded after it are returned: a read with it does not show a dismissal, a superseded mark or what an operator's merge brought onto the node. Omit it (or null) to read everything.";

export const ReadNodeObservationsArgs = Schema.Struct({
  path: Schema.NonEmptyString.annotate({ description: PATH_DESCRIPTION }),
  since: optionalCount(SINCE_DESCRIPTION),
});

export const ReadAncestorObservationsArgs = Schema.Struct({
  path: Schema.NonEmptyString.annotate({ description: PATH_DESCRIPTION }),
  depth: optionalCount(
    "How many ancestors to read, nearest first: 1 is the parent alone. Omit it (or null) to read every ancestor up to the host.",
  ),
  since: optionalCount(SINCE_DESCRIPTION),
});

export const NodeObservationLine = Schema.Struct({
  observation_id: Schema.String,
  /** Its place in the target's record; a cursor is one of these. */
  sequence: Schema.Int,
  /**
   * The node it is recorded on, by path: one of `nodes_read`. An ancestor read's only: a
   * node read reads one node, `path`, so every line would repeat it (Follow-ups G, D2 — the
   * bytes the interpretation adds are partly paid by this).
   */
  node: Schema.optionalKey(Schema.String),
  /** The observation in one line, as the planner's briefing names it. */
  line: Schema.String,
  /**
   * The start of its interpretation — what the worker who recorded it read into it — on one
   * line, cut at a word past 160 characters with an ellipsis (Follow-ups G, ST5b F2).
   */
  interpretation: Schema.String,
});

export const NodeObservationsOutcome = Schema.Struct({
  goal_id: Schema.String,
  /** The node the path named, as the tree prints it. */
  path: Schema.String,
  /** The nodes whose observations these are: the node itself, or its ancestors nearest first. */
  nodes_read: Schema.Array(Schema.String),
  /** How many observations of this goal and of the goals it reads those nodes hold. */
  total: Schema.Int,
  /** How many of them are newer than `since`; all of them when no cursor was passed. */
  new_since_cursor: Schema.Int,
  /** How many lines this answer carries: the oldest of the new ones, at most 100. */
  returned: Schema.Int,
  /**
   * The newest returned observation's sequence: pass it as `since` next time. When nothing
   * was returned it is the cursor that was passed, or 0.
   */
  cursor: Schema.Int,
  /**
   * When more remain than this answer carries: one line saying how many, that they are the
   * newer ones, and the exact call that returns them (ST5 F3); null when nothing remains.
   */
  next: Schema.NullOr(Schema.String),
  observations: Schema.Array(NodeObservationLine),
  /**
   * A node read only: the nodes directly under this one that hold observations, on them or
   * below, with how many. Read one of them for what it holds.
   */
  below: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ path: Schema.String, observations: Schema.Int }),
    ),
  ),
});

const READ_NODE_LINES = [
  "What this goal, and each goal it reads, has recorded on ONE node of the target's",
  "surface tree: the observations that tested that node itself, oldest first, one",
  "line each. Not what is recorded on the nodes under it — below names those that hold",
  "something, each with how many — and not what is recorded above it:",
  "read_ancestor_observations gives that.",
  "",
  "path is a node's path exactly as bit prints it. A path that names no node is refused",
  "with the nearest paths that exist.",
  "",
  "The answer gives total (how many the node holds), new_since_cursor, returned and",
  "cursor. Keep the cursor: pass it as since on your next read of the same path and you",
  "get only what was recorded after it. Without since you get everything, which is also",
  "what to do when you no longer have the cursor.",
  "",
  `One answer carries at most ${String(NODE_READ_MAX)} lines, the OLDEST first. When more remain, next says`,
  "how many — they are the NEWER observations, the latest work on the node — and gives",
  "the exact call that returns them; next is null when nothing remains.",
  "",
  "A read with since shows NEW observations and nothing else. It does not show that an",
  "observation you already have was dismissed since, or is now marked superseded, nor",
  "an older observation that an operator's merge of two nodes brought onto this one.",
  "For those, read without since: the answer is then everything the node holds now.",
  "",
  "This tool takes path and since. It has no depth, and one that is sent is not read:",
  "it reads one node. read_ancestor_observations is the read with a depth.",
  "",
  "Each line is a summary, and interpretation beside it is the start of what the worker",
  "who recorded it read into it — what a request needs, what a symptom means — cut at",
  `${String(NODE_LINE_INTERPRETATION_MAX)} characters. read_observation(observation_id) gives one in full: read it`,
  "before you build on it or contradict it.",
  "",
  LINKED_GOAL_LINE,
];

const READ_ANCESTOR_LINES = [
  "What this goal, and each goal it reads, has recorded on the ANCESTORS of one node:",
  "the observations that tested the node's parent, its parent, and so on up to the",
  "host — on those nodes themselves, never on their other descendants. What holds for",
  "/api/orders as a whole, or for the host, holds for every node under it, so read this",
  "before you test a node.",
  "",
  "depth is how many ancestors to read, nearest first: 1 is the parent alone. Leave it",
  "out to read every ancestor up to the host. nodes_read names the ancestors that were",
  "read; each line names the one it is recorded on. A host has no ancestor: nothing is",
  "returned.",
  "",
  "Each line is a summary, and interpretation beside it is the start of what the worker",
  "who recorded it read into it — what a request needs, what a symptom means — cut at",
  `${String(NODE_LINE_INTERPRETATION_MAX)} characters. read_observation(observation_id) gives one in full.`,
  "",
  "total, new_since_cursor, returned, cursor and next work as in read_node_observations",
  "— oldest first, and next names the call for the newer ones that remain — and this",
  "read has its own cursor: keep it apart from the node's. As there, a read with",
  "since shows new observations only: a dismissal, a superseded mark, or what an",
  "operator's merge brought onto an ancestor, needs a read without since.",
  "",
  LINKED_GOAL_LINE,
];

/**
 * The line a planner's main agent reads on both tools and on its three creation tools: the
 * read an intent's node needs (ST2 review 1, N7). The node's own read, because that is the
 * one that returns what the node holds; an ancestor read returns what is above the path it
 * was given, so it counts for those nodes and not for that path's.
 */
export const READ_NODE_BEFORE_INTENT_RULE =
  "An intent can name a node only after read_node_observations returned EVERY observation that node holds to you in this round: a read without since, following next until it is null. A since that skipped older ones, or a page whose next you did not follow, leaves the node unread. read_ancestor_observations counts for the ancestors it returned (nodes_read), not for the node whose path you passed.";

const nodeRead = <Name extends string, Args extends Schema.Top>(
  name: Name,
  lines: readonly string[],
  parameters: Args,
) =>
  Tool.make(name, {
    description: lines.join("\n"),
    parameters,
    success: NodeObservationsOutcome,
    failure: SurfaceReadRefused,
    failureMode: "return",
  }).addDependency(McpInvocation);

export const ReadNodeObservations = nodeRead(
  "read_node_observations",
  READ_NODE_LINES,
  ReadNodeObservationsArgs,
);
export const ReadAncestorObservations = nodeRead(
  "read_ancestor_observations",
  READ_ANCESTOR_LINES,
  ReadAncestorObservationsArgs,
);
/** The main agent's two reads: the same, with the rule its creation tools enforce. */
export const PlannerReadNodeObservations = nodeRead(
  "read_node_observations",
  [...READ_NODE_LINES, "", READ_NODE_BEFORE_INTENT_RULE],
  ReadNodeObservationsArgs,
);
export const PlannerReadAncestorObservations = nodeRead(
  "read_ancestor_observations",
  [...READ_ANCESTOR_LINES, "", READ_NODE_BEFORE_INTENT_RULE],
  ReadAncestorObservationsArgs,
);

/**
 * What `after` takes, and the one call it goes with. Also the end of the refusal for an
 * `after` sent any other way, so the rule reads the same in both places.
 */
const AFTER_RULE =
  "after continues a listing of ONE level — the nodes directly under one node — so it goes with path and depth 1, and with nothing else: read_surface(path, depth 1, after)";

export const ReadSurfaceArgs = Schema.Struct({
  path: optionalNone(Schema.String, {
    description:
      "The node to start from, by its path as bit prints it. Omit it (or null) for the whole target, every host.",
  }),
  depth: optionalCount(
    "How many levels below the starting node to list: 0 is that node alone, 1 adds what is directly under it. Omit it (or null) for everything below.",
  ),
  after: optionalNone(Schema.String, {
    description:
      "For the next page of one level: the next_after an earlier read_surface(path, depth 1) of the same path answered — the last path it listed. Only with path and depth 1. Omit it (or null) for the first page.",
  }),
});

export const ReadSurfaceOutcome = Schema.Struct({
  goal_id: Schema.String,
  /** The node the listing starts from, or null for the whole target. */
  path: Schema.NullOr(Schema.String),
  /** How many nodes are listed. */
  nodes: Schema.Int,
  /**
   * How many nodes of what was asked for are not listed: 0 when the listing is whole. In a
   * listing of several levels, the nodes of the levels that are one line each; in a page
   * of one level, the nodes that come after this page.
   */
  left_out: Schema.Int,
  /**
   * One line per node, parents before children: its path, then its counts. A level that
   * did not fit is one line under its parent, which counts it and names the call that
   * lists it. A page that is not the last ends with a line that says how to get the next.
   */
  structure: Schema.Array(Schema.String),
  /**
   * `read_surface(path, depth 1)` only — the listing of one level, which comes in pages:
   * how many nodes are directly under `path`.
   */
  level_total: Schema.optionalKey(Schema.Int),
  /** The same listing only: how many of those nodes this answer lists. */
  returned: Schema.optionalKey(Schema.Int),
  /**
   * The same listing only: the last path this page lists, to pass as `after` for the next
   * page; null on the last page.
   */
  next_after: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * What was reached through the hosts listed (execution contexts), a line each under its
   * host; no nodes, and not counted as any. Absent when there is none, and on a later page.
   */
  reached_through: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  ),
});

export const ReadSurface = Tool.make("read_surface", {
  description: [
    "The target's surface tree as this goal sees it: one line per node, parents before",
    "their children. Each line is the node's path, then how many of this goal's",
    "observations are recorded on it (and, where that differs, on it or anything below",
    "it), then how many unfinished intents name it. No observation is printed:",
    "read_node_observations(path) gives what a node holds.",
    "",
    "path starts the listing at one node; depth limits how far below it the listing",
    "goes. Leave both out for the whole tree. On a large target read the hosts first",
    "(depth 0 or 1) and then the branch you care about.",
    "",
    "A level is the nodes directly under one node. A listing has room for",
    `${String(STRUCTURE_MAX_LINES)} lines and never shows part of a level: a level is listed whole, or it is`,
    "one line under its parent that says how many nodes it holds and how to list them —",
    "'… 400 nodes under <path>, …: read_surface(<path>, depth 1) lists them'. The",
    "levels that lead to this goal's unfinished intents get the room first, then those",
    "that lead to its observations, then the others, nearest the top first. Every host",
    "is always listed. left_out says how many nodes are not listed.",
    "",
    "read_surface(path, depth 1) lists ONE level: the node, and the nodes directly",
    "under it in tree order. It is the one listing that comes in pages, of",
    `${String(STRUCTURE_MAX_LINES)} lines. It answers level_total (how many nodes are directly under path),`,
    "returned (how many of them this answer lists) and next_after. While next_after is",
    "not null there are more: call again with the same path and depth 1, and after set",
    "to next_after. The first page starts with path's own line; a later page lists only",
    "the nodes under it, each with its own counts. after is a path compared in tree",
    "order, so it works even if that node has since been merged away.",
    "",
    "after goes with path and depth 1 and with nothing else: sent without a path, with",
    "another depth or with none, the call is refused. A listing of more levels is not",
    "paged — where a level does not fit, its one line names the call that lists it.",
    "",
    "A briefing's API structure prints only the nodes this goal has an observation or an",
    "unfinished intent on, and those above them, under the same rule for a level that",
    "does not fit. Where it says '… N more nodes under <path>' or '… N nodes under",
    "<path>', read_surface(path, depth 1) lists what is directly under that path.",
    "",
    "reached_through names, under each host listed, the services and files that were",
    "reached only through it, one line each with its ctx_… id. They are no nodes.",
  ].join("\n"),
  parameters: ReadSurfaceArgs,
  success: ReadSurfaceOutcome,
  failure: SurfaceReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/* ── The handlers ────────────────────────────────────────────────────────────── */

/**
 * `since` and `depth` as a number: `undefined` for none, or a refusal that says what the
 * parameter takes and what the read does without it — `without`, in the tool's own words,
 * because "none" of a depth reads as no levels where it means no limit (ST2 review 2, N2).
 */
const countOf = (
  name: string,
  value: unknown,
  least: number,
  without: string,
): Effect.Effect<number | undefined, SurfaceReadRefused> => {
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value === "string" && (value.trim() === "" || isNullWord(value)))
    return Effect.succeed(undefined);
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= least
    ? Effect.succeed(parsed)
    : Effect.fail(
        refused(
          "invalid",
          `${name} is a whole number, ${String(least)} or more, and ${JSON.stringify(value)} is not one. Leave ${name} out ${without}. Nothing was read.`,
        ),
      );
};

/** The store's failures as a refusal the reader can act on. */
const asRefusal = (error: {
  readonly _tag: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly message?: string;
  readonly nearest?: readonly string[];
}): SurfaceReadRefused =>
  error._tag === "SurfaceRefused"
    ? refused(
        error.reason === "unknown_path" ? "unknown_path" : "invalid",
        `${error.detail ?? error.message ?? "that path could not be read"} Nothing was read.`,
        error.nearest ?? [],
      )
    : refused(
        "unavailable",
        "this target's record could not be reached, so nothing was read; the same call can be sent again",
      );

const onStore = <A>(
  stores: TargetStores["Service"],
  targetId: string,
  body: (store: ObservationStore["Service"]) => Effect.Effect<
    A,
    {
      readonly _tag: string;
      readonly reason?: string;
      readonly detail?: string;
      readonly message?: string;
      readonly nearest?: readonly string[];
    }
  >,
): Effect.Effect<A, SurfaceReadRefused> =>
  withTargetStore(stores, targetId, body).pipe(
    Effect.catch((error) => {
      const refusal = asRefusal(error);
      return refusal.reason === "unavailable"
        ? Effect.andThen(
            Effect.logError("a surface read could not reach the store", {
              targetId,
              failure: error._tag,
              cause: error,
            }),
            Effect.fail(refusal),
          )
        : Effect.fail(refusal);
    }),
  );

/** The target and goal a caller reads: its own, by its credential. */
const scopeOf = (stores: TargetStores["Service"], caller: CallerContext) =>
  Effect.gen(function* () {
    switch (caller._tag) {
      case "round":
      case "challenger":
      case "butler":
      case "goal":
        return { targetId: caller.targetId, goalId: caller.goalId };
      case "attempt": {
        const intent = yield* onStore(stores, caller.targetId, (store) =>
          store.intent(caller.intentId),
        );
        if (intent === undefined)
          return yield* refused(
            "invalid",
            `intent ${caller.intentId} is not recorded, so there is no goal to read under; nothing was read`,
          );
        return { targetId: caller.targetId, goalId: intent.goalId };
      }
      default:
        return yield* refused(
          "unauthorized",
          "the surface reads are a worker's, a planner stage's and the goal agent's, and this credential is none of those; nothing was read",
        );
    }
  });

/**
 * The three reads' handlers. `onNodesRead` is told the nodes a read returned what they hold
 * of — the node a path named for a node read, the ancestors for an ancestor read, and never
 * the path's own node there (ST2 review 1, N7): an ancestor read returns nothing recorded
 * on it — and the observations whose lines it returned. That is how the planner's endpoint
 * knows what its main agent has read this round (`roundReads.ts`): a node counts once every
 * observation on it is among the lines returned (Follow-ups D, RV-M1).
 */
export const surfaceReads = (
  stores: TargetStores["Service"],
  options: {
    readonly onNodesRead?: (
      caller: CallerContext,
      nodeIds: readonly string[],
      observationIds: readonly string[],
    ) => void;
  } = {},
) => {
  const read = (input: {
    readonly path: string;
    readonly ancestors: boolean;
    readonly since: unknown;
    readonly depth: unknown;
  }) =>
    Effect.gen(function* () {
      const caller = yield* McpInvocation;
      const since = yield* countOf(
        "since",
        input.since,
        0,
        "to read everything, not only what is new",
      );
      const depth = yield* countOf(
        "depth",
        input.depth,
        1,
        "to read every ancestor up to the host",
      );
      const scope = yield* scopeOf(stores, caller);
      const { found, reads } = yield* onStore(stores, scope.targetId, (store) =>
        Effect.gen(function* () {
          const found = yield* store.nodeObservations({
            goalId: scope.goalId,
            path: input.path,
            ancestors: input.ancestors,
            depth,
          });
          return {
            found,
            reads:
              found.rows.length === 0
                ? new Map<
                    string,
                    { readonly line: string; readonly interpretation: string }
                  >()
                : yield* goalObservationReads(store, scope.goalId),
          };
        }),
      );
      const pathOf = new Map(
        found.read.map((node) => [node.nodeId, node.path]),
      );
      // One line per observation, on the nearest node read that holds it.
      const nearest = new Map(
        found.read.map((node, index) => [node.nodeId, index]),
      );
      const byObservation = new Map<string, (typeof found.rows)[number]>();
      for (const row of found.rows) {
        const held = byObservation.get(row.observationId);
        if (
          held === undefined ||
          (nearest.get(row.nodeId) ?? 0) < (nearest.get(held.nodeId) ?? 0)
        )
          byObservation.set(row.observationId, row);
      }
      const all = [...byObservation.values()].sort(
        (a, b) => a.sequence - b.sequence,
      );
      const fresh =
        since === undefined ? all : all.filter((row) => row.sequence > since);
      const returned = fresh.slice(0, NODE_READ_MAX);
      const cursor = returned.at(-1)?.sequence ?? since ?? 0;
      const remaining = fresh.length - returned.length;
      options.onNodesRead?.(
        caller,
        found.read.map((node) => node.nodeId),
        returned.map((row) => row.observationId),
      );
      return {
        goal_id: scope.goalId,
        path: found.node.path,
        nodes_read: found.read.map((node) => node.path),
        total: all.length,
        new_since_cursor: fresh.length,
        returned: returned.length,
        cursor,
        // The newer ones a reader that stops here would miss, and the call for them (ST5 F3).
        next:
          remaining === 0
            ? null
            : morePageLine(
                remaining,
                "observation",
                `${input.ancestors ? "read_ancestor_observations" : "read_node_observations"}(path: ${JSON.stringify(found.node.path)}${depth === undefined ? "" : `, depth: ${String(depth)}`}, since: ${String(cursor)})`,
              ),
        observations: returned.map((row) => ({
          observation_id: row.observationId,
          sequence: row.sequence,
          ...(input.ancestors
            ? { node: pathOf.get(row.nodeId) ?? found.node.path }
            : {}),
          // Agent prose, so bit's tag is made inert in both, as read_observation does
          // (`attemptReads.ts`; Follow-ups G review 1, R1-L2).
          line: neutraliseTag(
            reads.get(row.observationId)?.line ?? row.observationId,
          ),
          interpretation: neutraliseTag(
            reads.get(row.observationId)?.interpretation ?? "",
          ),
        })),
        ...(input.ancestors ? {} : { below: found.below }),
      };
    });

  return {
    read_node_observations: Effect.fn("read_node_observations")(function* (
      input: typeof ReadNodeObservationsArgs.Type,
    ) {
      return yield* read({
        path: input.path,
        ancestors: false,
        since: input.since,
        depth: undefined,
      });
    }),

    read_ancestor_observations: Effect.fn("read_ancestor_observations")(
      function* (input: typeof ReadAncestorObservationsArgs.Type) {
        return yield* read({
          path: input.path,
          ancestors: true,
          since: input.since,
          depth: input.depth,
        });
      },
    ),

    read_surface: Effect.fn("read_surface")(function* (
      input: typeof ReadSurfaceArgs.Type,
    ) {
      const caller = yield* McpInvocation;
      const depth = yield* countOf(
        "depth",
        input.depth,
        0,
        "to list everything below the starting node",
      );
      const path =
        input.path === undefined ||
        input.path.trim() === "" ||
        isNullWord(input.path)
          ? undefined
          : input.path;
      // `after` as a path is matched: trimmed, runs of whitespace as one space.
      const after =
        input.after === undefined ||
        input.after.trim() === "" ||
        isNullWord(input.after)
          ? undefined
          : input.after.trim().replace(/\s+/gu, " ");
      if (after !== undefined && (path === undefined || depth !== 1)) {
        return yield* refused(
          "invalid",
          `${AFTER_RULE}. This call sent after ${
            path === undefined
              ? "without a path"
              : depth === undefined
                ? "without a depth"
                : `with depth ${String(depth)}`
          }. A listing of more than one level is not paged: where a level does not fit, its line names the call that lists it. Nothing was read.`,
        );
      }
      const scope = yield* scopeOf(stores, caller);
      const structure = yield* onStore(stores, scope.targetId, (store) =>
        store.surfaceStructure(scope.goalId, { path, depth }),
      );
      // What was reached through the hosts this listing is on, on its first page.
      const hosts = new Set(structure.map((node) => pathHost(node.path)));
      const behind =
        after !== undefined
          ? []
          : (yield* onStore(stores, scope.targetId, (store) =>
              readContexts(store, scope.targetId, scope.goalId),
            )).filter((each) => hosts.has(each.host));
      const reached =
        behind.length === 0
          ? {}
          : {
              reached_through: Object.fromEntries(
                [...new Set(behind.map((each) => each.host))].map((host) => [
                  host,
                  contextLines(behind.filter((each) => each.host === host)),
                ]),
              ),
            };
      const answer = (lines: readonly string[], leftOut: number) => ({
        ...reached,
        goal_id: scope.goalId,
        path: path === undefined ? null : (structure[0]?.path ?? path),
        left_out: leftOut,
        // Without the list marker the briefing prints its lines with.
        structure: lines.map((line) => line.slice(2)),
      });
      // One level under one node: the listing that pages.
      if (path !== undefined && depth === 1) {
        const page = structurePage(structure, after);
        return {
          ...answer(page.lines, page.leftOut),
          nodes: page.returned + (after === undefined ? 1 : 0),
          level_total: page.levelTotal,
          returned: page.returned,
          next_after: page.nextAfter,
        };
      }
      const listing = structureListing(structure);
      return {
        ...answer(listing.lines, listing.leftOut),
        nodes: structure.length - listing.leftOut,
      };
    }),
  };
};
