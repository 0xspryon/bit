/**
 * The `connections` of one `record_observation` call (execution contexts, step 2): each
 * checked when the observation is submitted, before a triage run is spent on it, and each
 * written in the transaction that writes the observation. The identity rules themselves are
 * `contextStore.ts`'s, one connection at a time; this module adds what a whole call needs:
 * the outcome each word goes with, where a `via` leads, and which entries of one call mean
 * one context.
 *
 * ## Entries of one call
 *
 * Nothing of a call is stored while it is checked, so the store cannot see that two of its
 * entries are about one new context. Two files read from one new file server are the plain
 * case. So entries are taken with the ones that say the most first — an id, then an address,
 * then neither — and one that gives neither joins the one before it through the same way in
 * with the same kind and name. `"new"` keeps it apart; another kind or name without `"new"`
 * on either is refused, because it does not say which it means. Entries that land on one
 * context — an id or an address sent twice — are one, whatever each called it. The same
 * grouping is made again at the write, which hands the id the first one got to the ones that
 * joined it.
 */
import {
  contextAddressOf,
  type ConnectionShows,
  type ExecutionContextKind,
  type ObservationConnectionInput,
  type ObservationOutcome,
  type RecordedConnection,
} from "@bit/contracts";
import { Effect } from "effect";

import {
  ConnectionRefused,
  sameContextName,
  type CheckedWayIn,
  type ConnectionWayIn,
  type ContextOperations,
  type WriteConnectionInput,
} from "./contextStore";
import type { DatabaseError } from "./sql";
import { normalisedPath, type SurfaceOperations } from "./surfaceStore";

/** A `via` that names a context and not a node. */
const isContextId = (via: string): boolean => via.startsWith("ctx_");

/** Why a connection does not go with its observation's outcome, or undefined. */
const outcomeProblem = (
  outcome: ObservationOutcome,
  shows: ConnectionShows,
): string | undefined => {
  if (outcome === "inconclusive")
    return "an inconclusive observation decided nothing about a way in, so it takes no connection: leave connections out";
  if (outcome === "positive")
    return shows === "not_reached"
      ? "not_reached goes with a negative outcome, and this one is positive: record what this way in does not reach as a negative observation of its own, or leave it out"
      : undefined;
  return shows === "not_reached"
    ? undefined
    : `${shows} goes with a positive outcome, and this one is negative: record what you reached as a positive observation of its own, or send not_reached when this way in as a whole does not get there`;
};

/** An earlier entry of the same call that says itself which context it means. */
interface CallContext {
  readonly index: number;
  /** The same for every entry that means the same context: its id, or a mark of this call. */
  readonly key: string;
  /** Its way in, as one string. */
  readonly way: string;
  /** What it is seen from, as one string. */
  readonly vantage: string;
  readonly kind: ExecutionContextKind | null;
  /** What it is called: by this entry, and by its record. */
  readonly names: readonly string[];
  readonly address: string | null;
  readonly saidNew: boolean;
  /** Its id, once it has one. */
  readonly contextId: string | null;
}

/** How much an entry says of which context it means: the order entries are taken in. */
const rankOf = (said: ObservationConnectionInput): number =>
  said.context !== undefined && said.context !== "new"
    ? 0
    : said.address !== undefined
      ? 1
      : 2;

const inOrder = (connections: readonly ObservationConnectionInput[]) =>
  [...connections.entries()].sort(
    ([a, one], [b, other]) => rankOf(one) - rankOf(other) || a - b,
  );

/** The entry of the same call this one joins, undefined for none, or why it cannot be told. */
const joinedOf = (
  earlier: readonly CallContext[],
  said: ObservationConnectionInput,
  way: string,
): CallContext | { readonly refused: string } | undefined => {
  if (said.context !== undefined || said.address !== undefined)
    return undefined;
  const same = earlier.filter((each) => each.way === way);
  const fits = same.filter(
    (each) =>
      (said.kind === undefined || said.kind === each.kind) &&
      (said.name === undefined ||
        // Whatever name any entry of this call gives that context.
        earlier.some(
          (other) =>
            other.key === each.key &&
            other.names.some((name) => sameContextName(said.name ?? "", name)),
        )),
  );
  const [first] = fits;
  const second = fits.find((each) => each.key !== first?.key);
  if (second === undefined && first !== undefined) return first;
  if (second !== undefined)
    return {
      refused: `it could mean connections[${String(first?.index)}] or connections[${String(second.index)}], which go through the same way in under one name: give them different names, and this one the name of the one it means`,
    };
  const other = same.find((each) => !each.saidNew);
  return other === undefined
    ? undefined
    : {
        refused: `it goes through the same way in as connections[${String(other.index)}] with another kind or name, and does not say whether it is something else: send context: "new" on it when it is, or the same kind and name when it is not`,
      };
};

/** What the store hands in for one call. */
export interface ConnectionCall {
  readonly targetId: string;
  readonly connections: readonly ObservationConnectionInput[];
}

export interface CheckConnections extends ConnectionCall {
  readonly outcome: ObservationOutcome;
  /** Whether a path is one the call's assets allow, by the rule `node` follows. */
  readonly accepts: (path: string) => Effect.Effect<boolean, DatabaseError>;
  /** The paths they allow, for a refusal. */
  readonly accepted: readonly string[];
  /** The host a node path is on, `host:port`. */
  readonly hostOf: (path: string) => string;
}

export interface WriteConnections extends ConnectionCall {
  readonly observationId: string;
  readonly at: number;
  /** Set for a positive whose triage settles now: a connection may then be left out. */
  readonly settling?: NonNullable<WriteConnectionInput["settling"]>;
}

const saidContext = (said: ObservationConnectionInput) => ({
  context: said.context ?? null,
  kind: said.kind ?? null,
  name: said.name ?? null,
  address: said.address ?? null,
});

const addressOf = (said: ObservationConnectionInput): string | null => {
  if (said.address === undefined) return null;
  const read = contextAddressOf(said.address);
  return "refused" in read ? null : read.address;
};

export const makeObservationConnections = (deps: {
  readonly contexts: ContextOperations;
  readonly surface: Pick<
    SurfaceOperations,
    "observationWayIn" | "recordedNode" | "keptPath"
  >;
}) => {
  const { contexts, surface } = deps;
  const refuse = (index: number, detail: string) =>
    new ConnectionRefused({
      detail: `connections[${String(index)}]: ${detail}`,
    });
  const at = <A, E>(
    index: number,
    effect: Effect.Effect<A, E | ConnectionRefused>,
  ) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof ConnectionRefused
          ? refuse(index, error.detail)
          : error,
      ),
    );

  /**
   * Holds every connection of a call to all rules as things stand; the first that breaks one
   * refuses the call. Reads only, inside the caller's transaction.
   */
  const check = Effect.fn("ObservationConnections.check")(function* (
    input: CheckConnections,
  ) {
    const earlier: CallContext[] = [];
    for (const [index, said] of inOrder(input.connections)) {
      const problem = outcomeProblem(input.outcome, said.shows);
      if (problem !== undefined) return yield* refuse(index, problem);
      const path = normalisedPath(said.via);
      let via: CheckedWayIn;
      let way: string;
      let vantage: string;
      if (isContextId(path)) {
        via = { from: "context", contextId: path };
        way = path;
        vantage = path;
      } else {
        if (!(yield* input.accepts(path)))
          return yield* refuse(
            index,
            `via '${path}' is not on the path of a url this observation lists. It takes the ctx_… id of a recorded service, or one of: ${input.accepted.join("; ")}`,
          );
        const host = input.hostOf(path);
        const node = yield* surface.recordedNode(input.targetId, path, host);
        via =
          node.nodeId === null
            ? { from: "new_node", hostNodeId: node.hostNodeId }
            : { from: "node", nodeId: node.nodeId };
        way = node.nodeId ?? (yield* surface.keptPath(input.targetId, path));
        vantage = host;
      }
      const joined = joinedOf(earlier, said, way);
      if (joined !== undefined && "refused" in joined)
        return yield* refuse(index, joined.refused);
      if (joined !== undefined) continue;
      const entry = {
        index,
        way,
        vantage,
        names: said.name === undefined ? [] : [said.name],
        saidNew: said.context === "new",
      };
      // An address an earlier entry gives at the same place is that entry's context.
      const address = addressOf(said);
      const twin =
        address !== null &&
        rankOf(said) === 1 &&
        (said.kind ?? "internal_service") === "internal_service"
          ? earlier.find(
              (each) => each.vantage === vantage && each.address === address,
            )
          : undefined;
      if (twin !== undefined) {
        earlier.push({ ...twin, ...entry });
        continue;
      }
      const { found } = yield* at(
        index,
        contexts.checkConnection({
          targetId: input.targetId,
          via,
          ...saidContext(said),
        }),
      );
      earlier.push({
        ...entry,
        key: found?.id ?? `connections[${String(index)}]`,
        kind: found?.kind ?? said.kind ?? null,
        names: found === undefined ? entry.names : [...entry.names, found.name],
        address: address ?? found?.address ?? null,
        contextId: found?.id ?? null,
      });
    }
  });

  /** Writes one entry, or refuses it before anything of it is written. */
  const writeOne = Effect.fnUntraced(function* (
    input: WriteConnections,
    index: number,
    said: ObservationConnectionInput,
    earlier: CallContext[],
  ) {
    const path = said.via.trim();
    let via: ConnectionWayIn;
    if (isContextId(path)) via = { from: "context", contextId: path };
    else {
      const node = yield* surface.observationWayIn({
        targetId: input.targetId,
        observationId: input.observationId,
        path,
      });
      if (node === undefined)
        return yield* new ConnectionRefused({
          detail: `via '${path}' is not on the path of a url this observation is recorded with`,
        });
      via = { from: "node", nodeId: node.nodeId, assetId: node.assetId };
    }
    const way = via.from === "node" ? via.nodeId : via.contextId;
    const joined = joinedOf(earlier, said, way);
    if (joined !== undefined && "refused" in joined)
      return yield* new ConnectionRefused({ detail: joined.refused });
    const written = yield* contexts.writeConnection({
      targetId: input.targetId,
      observationId: input.observationId,
      position: index,
      via,
      ...saidContext(said),
      ...(joined === undefined
        ? {}
        : { context: joined.contextId, kind: null, name: null }),
      shows: said.shows,
      resource: said.resource ?? null,
      at: input.at,
      checked: true,
      ...(input.settling === undefined ? {} : { settling: input.settling }),
    });
    if (joined === undefined)
      earlier.push({
        index,
        key: written.contextId,
        way,
        vantage: "",
        kind: written.kind,
        names:
          said.name === undefined ? [written.name] : [said.name, written.name],
        address: null,
        saidNew: said.context === "new",
        contextId: written.contextId,
      });
    const recorded: RecordedConnection = {
      context: written.contextId,
      kind: written.kind,
      name: written.name,
      created: written.created,
      ...(written.joinedFrom === null
        ? {}
        : {
            note: `Your observation ${written.joinedFrom} recorded this one while this observation was being checked, so it was joined and not recorded twice.`,
          }),
    };
    return recorded;
  });

  /**
   * Writes a checked call's connections, after the observation and its links. A connection
   * that no longer fits is left out when the observation's triage is settling — its verdict
   * is in, so the positive stands without it, and `leftOut` says why — and refuses the call
   * otherwise. Inside the caller's transaction.
   */
  const write = Effect.fn("ObservationConnections.write")(function* (
    input: WriteConnections,
  ) {
    const recorded = new Map<number, RecordedConnection>();
    const leftOut: string[] = [];
    const earlier: CallContext[] = [];
    for (const [index, said] of inOrder(input.connections)) {
      const one = writeOne(input, index, said, earlier);
      if (input.settling === undefined) {
        recorded.set(index, yield* at(index, one));
        continue;
      }
      const kept = yield* one.pipe(
        Effect.catch((error) =>
          error instanceof ConnectionRefused
            ? Effect.succeed({ detail: error.detail })
            : Effect.fail(error),
        ),
      );
      if ("detail" in kept)
        leftOut.push(
          `connections[${String(index)}] was not recorded: ${kept.detail}. The observation is recorded; do not send it again for this.`,
        );
      else recorded.set(index, kept);
    }
    return {
      recorded: [...recorded]
        .sort(([a], [b]) => a - b)
        .map(([, connection]) => connection),
      leftOut,
    };
  });

  return { check, write };
};
