/**
 * `register_fact` (findings loop F2): one tool definition on the worker, challenger,
 * main-agent and goal-agent endpoints — every role but the importer.
 *
 * It saves a fact about the target as **pending** and answers at once: nothing waits for
 * the operator, and a pending fact is given to no agent, the one that saved it included.
 * The operator approves, edits or declines it on the Facts page; an approved fact is in the
 * system prompt of every planner stage, goal-agent session and worker opened from then on.
 *
 * Not behind the task gate (`taskTool.ts`): a pending fact changes nothing an agent or the
 * graph reads, so there is nothing a session must have read first.
 */
import {
  FactBody,
  FactReason,
  MAX_FACT_CHARS,
  MAX_FACT_REASON_CHARS,
  optionalNoneId,
} from "@bit/contracts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import type { FactWriter } from "../persistence/factStore";
import type { CallerContext } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { McpInvocation } from "./invocation";

/** The fact was not saved, in words the agent can act on. */
export class RegisterFactRefused extends Schema.TaggedError<RegisterFactRefused>()(
  "RegisterFactRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "invalid",
      "unauthorized",
      "unavailable",
      // A finding intent's worker that has not read what its intent builds on (F5 review
      // 1, L3): a fact is a write like any other, and is held by the same gate.
      "intents_unread",
    ]),
    detail: Schema.String,
  },
) {}

/** What the agent is told once its fact is saved. */
export const FACT_SAVED_NOTE =
  "Saved for the operator's review. It is given to no agent, you included, until they approve it. Nothing waits on this: carry on.";

/**
 * What a retry is told about a fact the operator has decided since (F2 review 1, N2): the
 * answer names where the fact stands now, never `pending` for one that is not.
 */
export const FACT_REPLAY_NOTES = {
  pending: FACT_SAVED_NOTE,
  approved:
    "You saved this fact before and the operator approved it: agents that start on this target are told it. Nothing was saved again.",
  declined:
    "You saved this fact before and the operator declined it: it is given to no agent. Nothing was saved again.",
  retired:
    "You saved this fact before; the operator approved it and later retired it: it is given to no agent now. Nothing was saved again.",
} as const;

/**
 * A text parameter as the harness is shown it (F2 review 1, L2): a string with its
 * description and its longest length. The checks that decide — trimmed, not empty, the same
 * limit — are `decoded`'s; an annotation on a trimmed schema never reaches the advertised
 * JSON schema, because that is built from the side the agent sends.
 */
const advertisedText = <S extends Schema.Codec<string, string>>(
  decoded: S,
  maxLength: number,
  description: string,
) =>
  Schema.String.annotate({ description })
    .check(Schema.isMaxLength(maxLength))
    .pipe(Schema.decodeTo(decoded));

export const RegisterFactArgs = Schema.Struct({
  operation_id: Schema.NonEmptyString.annotate({
    description:
      "Stable operation identity. An exact retry replays and saves nothing twice; a new value for a new fact.",
  }),
  body: advertisedText(
    FactBody,
    MAX_FACT_CHARS,
    `The fact, as every agent on this target should read it: a few sentences of plain prose, at most ${String(MAX_FACT_CHARS)} characters. Say which host, endpoint or account it is about in the sentence itself.`,
  ),
  why: advertisedText(
    FactReason,
    MAX_FACT_REASON_CHARS,
    `Why it is worth every agent knowing: what it cost to learn, or what goes wrong without it. For the operator who reviews it; at most ${String(MAX_FACT_REASON_CHARS)} characters.`,
  ),
  // Any string, so an empty one reads as none in the handler (F2 review 1, N1).
  source_observation_id: optionalNoneId(Schema.String, {
    description:
      "The observation that showed it, by the id record_observation returned. Omit it (or null) when no observation did.",
  }),
});

export const RegisterFactOutcome = Schema.Struct({
  id: Schema.String,
  /** `pending` when saved; on a retry, where the fact stands now. */
  status: Schema.Literals(["pending", "approved", "declined", "retired"]),
  note: Schema.String,
  replayed: Schema.Boolean,
});

export const RegisterFact = Tool.make("register_fact", {
  description: [
    "Save a fact about this target for the operator to review. It is saved as pending",
    "and you carry on at once: nothing waits. A pending fact is given to no agent, you",
    "included; once the operator approves it, every planner, goal agent and worker that",
    "starts on this target is told it.",
    "",
    "WORTH STORING: things that cost something to learn, or where a wrong version would",
    "be expensive.",
    "- What only this app's behaviour reveals and that cost an attempt to find out:",
    "  which header carries the tenant, which host honours the session, that an amount",
    "  is in cents, a measured rate limit and what its refusal looks like.",
    "- A distilled claim from the target's own documents, with its quote and link.",
    "- What the operator told you about accounts, limits or things not to touch that is",
    "  not in your facts yet.",
    "",
    "NOT WORTH STORING: anything public and stable — how JWTs work, what a bug class is,",
    "methodology, the HTTP spec. A test result or a suspected vulnerability is not a",
    "fact either: record that as an observation.",
    "",
    "One fact per call, a few sentences, with any scope in the prose. Do not save a fact",
    "your FACTS ABOUT THIS TARGET already hold.",
  ].join("\n"),
  parameters: RegisterFactArgs,
  success: RegisterFactOutcome,
  failure: RegisterFactRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** Who is saving, from the credential alone. The importer has no facts tool. */
const writerOf = (caller: CallerContext): FactWriter | undefined => {
  const base = { targetId: caller.targetId, callerScope: caller.callerScope };
  switch (caller._tag) {
    case "attempt":
      return {
        ...base,
        role: "worker",
        intentId: caller.intentId,
        attemptId: caller.attemptId,
      };
    case "round":
      return {
        ...base,
        role: "main",
        goalId: caller.goalId,
        roundId: caller.roundId,
        stage: null,
      };
    case "challenger":
      return {
        ...base,
        role: "challenger",
        goalId: caller.goalId,
        roundId: caller.roundId,
        stage: caller.stage,
      };
    case "goal":
      return {
        ...base,
        role: "goal",
        goalId: caller.goalId,
        goalSessionId: caller.goalSessionId,
      };
    case "importer":
      return undefined;
  }
};

/** The handler, the same on every endpoint that lists the tool. */
export const registerFactHandler = Effect.gen(function* () {
  const stores = yield* TargetStores;
  return Effect.fn("register_fact")(function* (
    input: typeof RegisterFactArgs.Type,
  ) {
    const caller = yield* McpInvocation;
    const writer = writerOf(caller);
    if (writer === undefined)
      return yield* new RegisterFactRefused({
        reason: "unauthorized",
        detail: "this credential's role saves no facts; nothing was saved",
      });
    const saved = yield* withTargetStore(stores, caller.targetId, (store) =>
      store.savePendingFact(writer, {
        operationId: input.operation_id,
        body: input.body,
        why: input.why,
        // Absent, null, the word "null" and an empty string are all no source.
        sourceObservationId: input.source_observation_id?.trim() || null,
      }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "FactWriteRefused" &&
        (error.reason === "conflict" || error.reason === "invalid")
          ? new RegisterFactRefused({
              reason: error.reason,
              detail: error.detail,
            })
          : new RegisterFactRefused({
              reason: "unavailable",
              detail:
                "this target's database could not be reached, so the fact was not saved; try again with the same operation_id",
            }),
      ),
    );
    return {
      id: saved.id,
      status: saved.status,
      note: saved.replayed ? FACT_REPLAY_NOTES[saved.status] : FACT_SAVED_NOTE,
      replayed: saved.replayed,
    };
  });
});
