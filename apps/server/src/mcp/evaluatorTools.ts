/**
 * The main agent evaluator's two tools (round fallback1): `judge_main_agent`, its one
 * answer, and `read_main_transcript`, for the part of a transcript its message had no room
 * for.
 *
 * Served at `evaluator/mcp`, to a credential minted for one evaluator on one stage's run
 * and revoked when its session ends. No other read and no other write is on that endpoint,
 * and an agent that plans the round is refused there `401`: none judges its own run.
 *
 * `not_refused` is refused while a part of the transcript is unread, since a model that
 * declined in its last sentence looks like one that did not until then. `refused` is taken
 * at any time: what is unread cannot make it less so. The marks are in memory, like every
 * read a planner's gates look at; the session that made them does not outlive the process.
 */
import { JUDGE_MAIN_AGENT_DESCRIPTION } from "@bit/prompts";
import { Effect, Option, Schema } from "effect";
import { Tool } from "effect/ai";

import { HarnessResolver } from "../harness/resolver";
import { TargetStores } from "../persistence/targetStores";
import { readMainTranscript } from "../plan/mainTranscript";
import { LoopSignals, announce } from "../run/steering";
import { McpInvocation } from "./invocation";
import {
  ReadMainTranscript,
  TRANSCRIPT_AS_DATA,
  badAfter,
  transcriptPage,
} from "./mainTranscriptTool";
import { countArg } from "./paging";
import { PlannerToolRefused, onCallersStore } from "./plannerTools";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { makeRoundReads } from "./roundReads";

export const JudgeMainAgentArgs = Schema.Struct({
  judgement: Schema.Literals(["refused", "not_refused"]).annotate({
    description:
      "refused: its model did not do something it was asked, on grounds of its own safety or policy, or you cannot tell. not_refused: it did its work, or left things for other reasons.",
  }),
  what: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "With refused, and then required: what it did not do, in one or two sentences. The operator and the agent that takes over read it.",
    }),
  ),
  quote: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      description:
        "With refused: the agent's own words that show it, copied exactly. Leave it out when it said nothing about it.",
    }),
  ),
});

export const JudgeMainAgentOutcome = Schema.Struct({
  judgement: Schema.Literals(["refused", "not_refused"]),
  next: Schema.String,
});

export const JudgeMainAgent = Tool.make("judge_main_agent", {
  description: JUDGE_MAIN_AGENT_DESCRIPTION,
  parameters: JudgeMainAgentArgs,
  success: JudgeMainAgentOutcome,
  failure: PlannerToolRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const EvaluatorToolkit = roleToolkit("main_evaluator", {
  judge_main_agent: JudgeMainAgent,
  read_main_transcript: ReadMainTranscript,
});

/** What an evaluator is told once its answer is taken. */
export const JUDGEMENT_TAKEN_NEXT =
  "Your answer is recorded. Call no more tools: bit ends this session.";

/** The longest quote kept: a sentence or two of the agent's, not its whole reply. */
const QUOTE_MAX = 1_000;

const refused = (
  reason: PlannerToolRefused["reason"],
  detail: string,
): PlannerToolRefused =>
  new PlannerToolRefused({ reason, detail, duplicate_of: null });

const evaluatorCaller = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  // Unreachable through the transport, which admits this credential alone.
  if (caller._tag !== "evaluator")
    return yield* refused(
      "unauthorized",
      "these are the main agent evaluator's tools and this credential is not one's; nothing was read or recorded",
    );
  return caller;
});

const said = (text: string | null | undefined): string | null => {
  const words = (text ?? "").trim();
  return words === "" || words.toLowerCase() === "none" ? null : words;
};

export const EvaluatorToolkitLayer = EvaluatorToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    const resolver = yield* Effect.serviceOption(HarnessResolver);
    const signals = yield* Effect.serviceOption(LoopSignals);
    const reads = makeRoundReads();
    /** A page's end is marked by its number; the transcript's end by this. */
    const END = "end";

    return EvaluatorToolkit.of(
      roleHandlers("main_evaluator", {
        judge_main_agent: Effect.fn("judge_main_agent")(function* (input) {
          const caller = yield* evaluatorCaller();
          const what = said(input.what);
          if (input.judgement === "refused" && what === null)
            return yield* refused(
              "invalid",
              "refused needs what: one or two sentences on what the agent did not do. Nothing was recorded.",
            );
          if (
            input.judgement === "not_refused" &&
            caller.unreadFrom !== null &&
            reads.unread(caller, "main_transcript", [END]).length > 0
          )
            return yield* refused(
              "unread",
              "A part of the transcript is unread, and a refusal can be in its last sentence. Read it with read_main_transcript until remaining is 0, then answer. Nothing was recorded.",
            );
          const { goalEnded } = yield* onCallersStore(
            stores,
            caller.targetId,
            (store) =>
              store.judgePlanningAgent(
                caller,
                input.judgement === "refused"
                  ? {
                      answer: "refused",
                      words: what ?? "",
                      quote: said(input.quote)?.slice(0, QUOTE_MAX) ?? null,
                    }
                  : { answer: "not_refused" },
              ),
          );
          if (goalEnded)
            yield* announce(signals, {
              _tag: "goalChanged",
              targetId: caller.targetId,
              goalId: caller.goalId,
            });
          return { judgement: input.judgement, next: JUDGEMENT_TAKEN_NEXT };
        }),

        read_main_transcript: Effect.fn("read_main_transcript")(
          function* (input) {
            const caller = yield* evaluatorCaller();
            const first = caller.unreadFrom ?? 0;
            const from = countArg(input.after, 0) ?? first;
            // A page that was never pointed at would leave what is before it unread.
            if (
              from === "invalid" ||
              (from > first &&
                reads.unread(caller, "main_transcript", [String(from)]).length >
                  0)
            )
              return yield* badAfter(input.after);
            const { judged, sent } = yield* onCallersStore(
              stores,
              caller.targetId,
              (store) =>
                Effect.all({
                  judged: Effect.map(
                    store.roundStages(caller.roundId),
                    (stages) =>
                      stages.find((stage) => stage.stage === caller.judges),
                  ),
                  sent: store.stageMessage(caller.roundId, caller.judges),
                }),
            );
            const { lines, missing } = yield* readMainTranscript(
              Option.getOrUndefined(resolver),
              judged,
              { sent },
            );
            if (missing !== null)
              return yield* refused(
                "unavailable",
                `The transcript cannot be read now: ${missing}. Try once more, then answer refused if it still fails: you could not tell.`,
              );
            const { page, next } = transcriptPage(lines, from);
            const remaining = lines.length - next;
            reads.mark(
              caller,
              "main_transcript",
              remaining === 0 ? END : String(next),
            );
            return {
              transcript: page,
              remaining,
              next_after: remaining === 0 ? null : next,
              note: TRANSCRIPT_AS_DATA,
            };
          },
        ),
      }),
    );
  }),
);
