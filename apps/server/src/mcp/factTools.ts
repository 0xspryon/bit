/**
 * `read_facts(path?)` (surface tree ST4): every planner stage, the butler, the goal agent and
 * a worker read the operator's approved facts on one node, above it and below it — the
 * read a worker's "below" pointer line names, as `read_constraints` is for rules. Only the
 * operator's word makes a fact; nothing here writes (the goal agent's `save_fact`, on that
 * word, is in `goalTools.ts`).
 */
import { factLines, optionalNone } from "@bit/contracts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import { factsInScope } from "../persistence/factStore";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { McpInvocation } from "./invocation";

/** `read_facts`' refusal, in words the agent can act on. */
export class FactToolRefused extends Schema.TaggedError<FactToolRefused>()(
  "FactToolRefused",
  {
    reason: Schema.Literals(["unknown_path", "unauthorized", "unavailable"]),
    detail: Schema.String,
    /** The nearest node paths that exist, for `unknown_path`; empty otherwise. */
    nearest: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const ReadFactsArgs = Schema.Struct({
  path: optionalNone(Schema.String, {
    description:
      "The node to read, by its path exactly as bit prints it. Omit it (or null) for every approved fact of the target.",
  }),
});

export const ReadFactsOutcome = Schema.Struct({
  /** The node the path named, as the tree prints it; null when no path was given. */
  path: Schema.NullOr(Schema.String),
  /** How many facts hold on the node: on it, above it and on the whole target. */
  applying_count: Schema.Int,
  /** Those facts by node, as lines: the node, then each fact as `- [id] text`. */
  applying: Schema.Array(Schema.String),
  /** How many sit on nodes strictly below the node; 0 with no path. */
  below_count: Schema.Int,
  /** The same lines for the facts below it. */
  below: Schema.Array(Schema.String),
});

export const ReadFacts = Tool.make("read_facts", {
  description: [
    "The operator's approved facts about this target: what is true of it, each on one",
    "node of the surface tree and everything under it, or on the whole target.",
    "",
    "With path: applying lists the facts that hold on that node — on it, on the nodes",
    "above it and on the whole target — and below lists those on nodes under it, which",
    "hold only there. With no path: every approved fact, under applying.",
    "",
    "Each line is '- [fact id] text' under the node it sits on. A fact a check",
    "contradicted carries that check's attempt and reason on the line after it. A path",
    "that names no node is refused with the nearest paths that exist. Read-only.",
  ].join("\n"),
  parameters: ReadFactsArgs,
  success: ReadFactsOutcome,
  failure: FactToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** `read_facts`' handler, the same for every role that has it. */
export const readFactsHandler = (stores: TargetStores["Service"]) =>
  Effect.fn("read_facts")(function* (input: typeof ReadFactsArgs.Type) {
    const caller = yield* McpInvocation;
    switch (caller._tag) {
      case "attempt":
      case "round":
      case "challenger":
      case "butler":
      case "goal":
        break;
      default:
        return yield* new FactToolRefused({
          reason: "unauthorized",
          detail:
            "read_facts is a worker's, a planner stage's and the goal agent's, and this credential is none of those; nothing was read",
          nearest: [],
        });
    }
    const path =
      input.path === undefined ||
      input.path === null ||
      input.path.trim() === ""
        ? undefined
        : input.path;
    const read = yield* withTargetStore(stores, caller.targetId, (store) =>
      Effect.gen(function* () {
        const facts = yield* store.readFacts(caller.targetId, path);
        if (caller._tag !== "goal") return facts;
        // The goal agent reads the set it is sent (ST4 fix 1, RV-L3): none on a host the
        // target's scope rules out (design §7).
        const scope = yield* store.targetScope(caller.targetId);
        return {
          ...facts,
          applying: factsInScope(facts.applying, scope),
          below: factsInScope(facts.below, scope),
        };
      }),
    ).pipe(
      Effect.catch((error: { readonly _tag: string }) => {
        const refused = error as {
          readonly _tag: string;
          readonly reason?: string;
          readonly detail?: string;
          readonly nearest?: readonly string[];
        };
        if (refused._tag === "SurfaceRefused")
          return Effect.fail(
            new FactToolRefused({
              reason: "unknown_path",
              detail: `${refused.detail ?? "that path names no node"} Nothing was read.`,
              nearest: [...(refused.nearest ?? [])],
            }),
          );
        return Effect.andThen(
          Effect.logError("read_facts could not reach the store", {
            targetId: caller.targetId,
            failure: error._tag,
            cause: error,
          }),
          Effect.fail(
            new FactToolRefused({
              reason: "unavailable",
              detail:
                "this target's record could not be reached, so nothing was read; the same call can be sent again",
              nearest: [],
            }),
          ),
        );
      }),
    );
    return {
      path: read.node,
      applying_count: read.applying.length,
      applying: [...factLines(read.applying)],
      below_count: read.below.length,
      below: [...factLines(read.below)],
    };
  });
