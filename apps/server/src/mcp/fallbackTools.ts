/**
 * The tools of a round's fallback main agent (round fallback1): the main agent's, and
 * `read_main_transcript`, which gives it the main agent's run in pages.
 *
 * Served at `fallback/mcp`, to a round credential minted for the fallback. The main agent's
 * own credential is refused there and is revoked before this one is minted, so a round never
 * has two agents that write.
 */
import { Effect, Option } from "effect";

import { readMainTranscript } from "../plan/mainTranscript";
import { McpInvocation } from "./invocation";
import {
  ReadMainTranscript,
  TRANSCRIPT_AS_DATA,
  badAfter,
  transcriptPage,
} from "./mainTranscriptTool";
import { countArg } from "./paging";
import {
  PLANNER_TOOLS,
  PLANNER_WRITES,
  PlannerToolRefused,
  makePlannerHandlers,
  onCallersStore,
  taskUnread,
} from "./plannerTools";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { gateHandlers } from "./taskTool";

export const FallbackToolkit = roleToolkit("fallback", {
  read_main_transcript: ReadMainTranscript,
  ...PLANNER_TOOLS,
});

export const FallbackToolkitLayer = FallbackToolkit.toLayer(
  Effect.gen(function* () {
    const { stores, resolver, tasks, handlers } = yield* makePlannerHandlers;
    const own = FallbackToolkit.of(
      roleHandlers("fallback", {
        ...handlers,

        read_main_transcript: Effect.fn("read_main_transcript")(
          function* (input) {
            const caller = yield* McpInvocation;
            // Unreachable through the transport, which admits this credential alone.
            if (caller._tag !== "round" || caller.fallback !== true)
              return yield* new PlannerToolRefused({
                reason: "unauthorized",
                detail:
                  "this is a round's fallback main agent's tool and this credential is not one's; nothing was read",
                duplicate_of: null,
              });
            const from = countArg(input.after, 0) ?? 0;
            const main = (yield* onCallersStore(
              stores,
              caller.targetId,
              (store) => store.roundStages(caller.roundId),
            )).find((stage) => stage.kind === "main");
            const { lines, missing } = yield* readMainTranscript(
              Option.getOrUndefined(resolver),
              main,
            );
            if (from === "invalid" || (from > 0 && from >= lines.length))
              return yield* badAfter(input.after);
            const { page, next } = transcriptPage(lines, from);
            const remaining = lines.length - next;
            return {
              transcript: page,
              remaining,
              next_after: remaining === 0 ? null : next,
              note:
                missing === null
                  ? TRANSCRIPT_AS_DATA
                  : `There is no transcript to read: ${missing}. Go by what your task says of its run.`,
            };
          },
        ),
      }),
    );
    return gateHandlers(tasks, own, PLANNER_WRITES, taskUnread);
  }),
);
