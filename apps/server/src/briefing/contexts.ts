/**
 * What was reached through a target's assets, as agents read it (execution contexts, step
 * 2): one line per context, the same in the planner's and the goal agent's briefing, in a
 * worker's task and under a host in `read_surface`; and an observation's own connections in
 * `read_observation`.
 *
 * Contexts are the target's, like the tree. What is said of one is a reader's: its status,
 * what was reached and which observations show it come from the observations of the goal and
 * of the goals it reads. One those say nothing of is named as another goal's. What agents
 * may do with it is the target's, and every line says it (round contexts4).
 */
import {
  contextStateOf,
  isStanding,
  type ConnectionShows,
} from "@bit/contracts";
import { neutraliseTag, permissionWords } from "@bit/prompts";
import { Effect } from "effect";

import type {
  ContextOrigin,
  RelationshipEvidence,
  StoredContext,
} from "../persistence/contextStore";
import type { ObservationStore } from "../persistence/store";
import { oneLineClaim } from "./coverage";

/** The most contexts one list prints; it says how many more there are. */
export const CONTEXTS_LISTED = 30;
/** The most ways in, resources and observations one context's line names. */
const LINE_ITEMS = 3;
const NAME_MAX = 60;
const RESOURCE_MAX = 80;

/** One context as one goal reads it. */
export interface ReadContext {
  readonly contextId: string;
  /** The host its way in starts at, as the tree prints it, also at the end of a chain. */
  readonly host: string;
  readonly line: string;
}

/** An agent's words on one line, with bit's own tag made inert. */
const prose = (text: string, max: number): string =>
  neutraliseTag(oneLineClaim(text, max));

const SHOWS_WORDS: Readonly<Record<ConnectionShows, string>> = {
  suggests: "suggests it",
  reached: "reached",
  impact: "impact",
  not_reached: "not reached",
};

/** The first few of a list and how many it leaves out, or undefined for none. */
const few = (items: readonly string[]): string | undefined =>
  items.length === 0
    ? undefined
    : `${items.slice(0, LINE_ITEMS).join(", ")}${items.length > LINE_ITEMS ? ` and ${String(items.length - LINE_ITEMS)} more` : ""}`;

/** What a context is, in the words every line starts with. */
const identityOf = (
  context: Pick<StoredContext, "contextId" | "kind" | "name" | "address">,
): string =>
  [
    context.contextId,
    `${context.kind} "${prose(context.name, NAME_MAX)}"`,
    ...(context.kind === "file_server"
      ? []
      : [context.address ?? "address unknown"]),
  ].join(" · ");

/** The observations of a context, newest first, each with what it shows. */
const observationsOf = (
  evidence: readonly RelationshipEvidence[],
): string[] => {
  const byId = new Map<string, string[]>();
  for (const each of evidence) {
    const marks = byId.get(each.observationId) ?? [];
    const mark = isStanding(each)
      ? SHOWS_WORDS[each.shows]
      : each.withdrawnAt === null
        ? "dismissed"
        : "withdrawn by the operator";
    if (!marks.includes(mark)) marks.push(mark);
    if (each.waiting && !marks.includes("triage pending"))
      marks.push("triage pending");
    byId.set(each.observationId, marks);
  }
  return [...byId]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([id, marks]) => `${id} (${marks.join(", ")})`);
};

/** Whether evidence that still counts points to a context or reached it. */
const pointsThere = (evidence: readonly RelationshipEvidence[]): boolean =>
  evidence.some((each) => isStanding(each) && each.shows !== "not_reached");

/**
 * A target's contexts as one goal reads them, oldest first. Empty where the target has none,
 * with nothing else read.
 */
export const readContexts = Effect.fnUntraced(function* (
  store: ObservationStore["Service"],
  targetId: string,
  goalId: string,
  /** Only what these observations say, and only the contexts they speak of. */
  only?: ReadonlySet<string>,
) {
  const all = yield* store.targetContexts(targetId);
  if (all.length === 0) return [];
  const permissions = new Map(
    (yield* store.targetPermissions(targetId)).services.map((each) => [
      each.contextId,
      each,
    ]),
  );
  const paths = yield* store.surfaceNodePaths(targetId);
  const goals = new Set(yield* store.readableGoals(goalId));
  const byId = new Map(all.map((each) => [each.contextId, each]));
  const hostOf = (origin: ContextOrigin): string => {
    let at = origin;
    for (let hops = 0; hops < 64 && "contextId" in at; hops += 1) {
      const next = byId.get(at.contextId);
      if (next === undefined) return "";
      at = next.vantage;
    }
    return "nodeId" in at ? (paths.get(at.nodeId) ?? "") : "";
  };
  const wayName = (origin: ContextOrigin): string => {
    if ("nodeId" in origin) return paths.get(origin.nodeId) ?? origin.nodeId;
    const through = byId.get(origin.contextId);
    return through === undefined
      ? origin.contextId
      : `${through.contextId} (${prose(through.name, NAME_MAX)})`;
  };
  const mayRead = (each: RelationshipEvidence): boolean =>
    each.goalId !== null &&
    goals.has(each.goalId) &&
    (only === undefined || only.has(each.observationId));
  return all.flatMap((context): ReadContext[] => {
    const waysIn = context.waysIn
      .map((way) => ({
        from: way.from,
        evidence: way.evidence.filter(mayRead),
      }))
      .filter((way) => only === undefined || way.evidence.length > 0);
    const evidence = waysIn.flatMap((way) => way.evidence);
    if (only !== undefined && !pointsThere(evidence)) return [];
    const state = contextStateOf({ waysIn });
    // A way in only another goal's observations speak of is named without a status.
    const ways = waysIn.map((way, index) => {
      const status = state.waysIn[index];
      return way.evidence.length === 0 || status === state.status
        ? wayName(way.from)
        : `${wayName(way.from)} (${status ?? ""})`;
    });
    const resources = [
      ...new Set(
        evidence
          .filter((each) => isStanding(each) && each.shows !== "not_reached")
          .flatMap((each) =>
            each.resource === null ? [] : [prose(each.resource, RESOURCE_MAX)],
          ),
      ),
    ];
    const reached = few(resources);
    const permitted = permissions.get(context.contextId);
    // Once nothing stands, the ones that fell say why it is unproven.
    const standing = evidence.filter(isStanding);
    const shown = few(
      observationsOf(standing.length === 0 ? evidence : standing),
    );
    return [
      {
        contextId: context.contextId,
        host: hostOf(context.vantage),
        line: [
          identityOf(context),
          ...(evidence.length === 0
            ? ["recorded by another goal"]
            : [state.status, `impact ${state.impact}`]),
          ...(permitted === undefined
            ? []
            : [`agents may: ${permissionWords(permitted)}`]),
          `through ${few(ways) ?? "nothing recorded"}`,
          ...(reached === undefined ? [] : [`there: ${reached}`]),
          ...(shown === undefined ? [] : [shown]),
        ].join(" · "),
      },
    ];
  });
});

/** A list's lines, the newest {@link CONTEXTS_LISTED}, and one that counts the older rest. */
export const contextLines = (
  contexts: readonly ReadContext[],
): readonly string[] => {
  const older = contexts.length - CONTEXTS_LISTED;
  return [
    ...contexts.slice(-CONTEXTS_LISTED).map((each) => each.line),
    ...(older <= 0
      ? []
      : [
          `… ${String(older)} older one${older === 1 ? " is" : "s are"} not listed here.`,
        ]),
  ];
};

/**
 * What a finding intent's claim rests on reached (round contexts3), for the worker that
 * writes its report: the contexts that the observations of the intents it builds on, and of
 * its own attempts, are connected to, **as those observations alone show them**. What another
 * intent showed there is not this claim's, and a report must not take it for its own. A way
 * in that did not get there connects nothing.
 */
export const findingContextLines = Effect.fnUntraced(function* (
  store: ObservationStore["Service"],
  targetId: string,
  goalId: string,
  intentIds: readonly string[],
) {
  const own = new Set(
    (yield* Effect.forEach(intentIds, (id) => store.observationsForIntent(id)))
      .flat()
      .map((each) => each.observationId),
  );
  return own.size === 0
    ? []
    : contextLines(yield* readContexts(store, targetId, goalId, own));
});

/**
 * One observation's own connections, a line each in the order it recorded them: what it
 * shows, of which context, through what. One the operator withdrew says so, with the reason.
 */
export const observationConnectionLines = Effect.fnUntraced(function* (
  store: ObservationStore["Service"],
  targetId: string,
  observationId: string,
) {
  const all = yield* store.targetContexts(targetId);
  const own = all.flatMap((context) =>
    context.waysIn.flatMap((way) =>
      way.evidence
        .filter((each) => each.observationId === observationId)
        .map((evidence) => ({ context, from: way.from, evidence })),
    ),
  );
  if (own.length === 0) return [];
  const paths = yield* store.surfaceNodePaths(targetId);
  return own
    .sort((a, b) => a.evidence.position - b.evidence.position)
    .map(({ context, from, evidence }) =>
      [
        `${SHOWS_WORDS[evidence.shows]}: ${identityOf(context)}`,
        `through ${"nodeId" in from ? (paths.get(from.nodeId) ?? from.nodeId) : from.contextId}`,
        ...(evidence.resource === null
          ? []
          : [`there: ${prose(evidence.resource, RESOURCE_MAX)}`]),
        ...(evidence.withdrawnReason === null
          ? []
          : [
              `withdrawn by the operator, so it no longer counts: ${prose(evidence.withdrawnReason, 200)}`,
            ]),
      ].join(" · "),
    );
});
