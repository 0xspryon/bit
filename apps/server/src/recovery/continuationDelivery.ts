/**
 * How a startup continuation reaches its surface (S7.3), taken out of `main.ts` so the
 * routing is tested (goal port P8, P7 review L2): a goal's note goes into the goal-agent
 * session that was cut off, never the goal's first.
 */
import { Effect } from "effect";

import type { ScopeImporter } from "../import/scopeImporter";
import type { GoalConversations } from "../plan/goalConversation";
import type { RunSupervisor } from "../run/supervisor";
import type { ContinuationRequest } from "./continuation";
import type { ContinuationOutcome } from "./continuationDispatcher";

/**
 * How a continuation reaches its surface, and the only place the three are named.
 *
 * Each one is the surface's *ordinary* entry point, which is the point of S7.3's split: the
 * two conversations take a message through the same `send` an operator's message goes
 * through — so the resume it performs is slice 6's and there is not a second one — and the
 * worker takes `continueAttempt`, which is a new attempt identity rather than a message
 * into an old one.
 */
export const continuationDelivery = (deps: {
  readonly supervisor: RunSupervisor["Service"];
  readonly importer: ScopeImporter["Service"];
  readonly conversations: GoalConversations["Service"];
  readonly targetId: string;
  /** The target's workspace, where a continued attempt runs. */
  readonly workspace: string;
  /** Whether it is the target's own folder (goal port W1): `RunInput.targetFolder`. */
  readonly targetFolder?: boolean | undefined;
  /** The continued attempt's title. */
  readonly title: string;
}) =>
  Effect.fnUntraced(function* (input: {
    readonly request: ContinuationRequest;
    readonly instruction: string;
  }) {
    // The decoded subject, not a cast of it: the switch below is exhaustive over
    // `ContinuationSubject`, so a fourth surface is a compile error here rather than a
    // continuation that is queued and silently never delivered.
    const subject = input.request.subject;
    switch (subject.kind) {
      case "attempt": {
        const started = yield* Effect.result(
          deps.supervisor.continueAttempt({
            targetId: deps.targetId,
            replacesAttemptId: subject.attemptId,
            workspace: deps.workspace,
            targetFolder: deps.targetFolder,
            title: deps.title,
            note: input.instruction,
          }),
        );
        return started._tag === "Success"
          ? ({
              _tag: "dispatched",
              detail: `attempt ${started.success.attemptId} carries on from ${subject.attemptId} on session ${started.success.harnessSessionId}`,
            } as const satisfies ContinuationOutcome)
          : ({
              _tag: "refused",
              detail: `${started.failure.reason}: ${started.failure.detail}`,
            } as const satisfies ContinuationOutcome);
      }
      case "importer": {
        const accepted = yield* Effect.result(
          deps.importer.send({
            targetId: deps.targetId,
            importId: subject.importId,
            text: input.instruction,
            // bit's own note: it goes inside bit's tag, never as the operator's words.
            fromBit: true,
          }),
        );
        return accepted._tag === "Success"
          ? ({
              _tag: "dispatched",
              detail: `import ${accepted.success.importId} (${accepted.success.conversation}) on session ${accepted.success.harnessSessionId}`,
            } as const satisfies ContinuationOutcome)
          : ({
              _tag: "refused",
              detail: `${accepted.failure.reason}: ${accepted.failure.detail}`,
            } as const satisfies ContinuationOutcome);
      }
      case "goal": {
        const accepted = yield* Effect.result(
          deps.conversations.send({
            targetId: deps.targetId,
            goalId: subject.goalId,
            // The session cut off mid-turn, or — on a row from before several sessions
            // per goal — the goal's first, which has the goal's own id.
            goalSessionId: subject.goalSessionId ?? subject.goalId,
            text: input.instruction,
            // bit's own note: inside bit's tag, never as the operator's words.
            fromBit: true,
          }),
        );
        return accepted._tag === "Success"
          ? ({
              _tag: "dispatched",
              detail: `goal ${subject.goalId} (${accepted.success.conversation}) on session ${accepted.success.harnessSessionId}`,
            } as const satisfies ContinuationOutcome)
          : ({
              _tag: "refused",
              detail: `${accepted.failure.reason}: ${accepted.failure.detail}`,
            } as const satisfies ContinuationOutcome);
      }
    }
  });
