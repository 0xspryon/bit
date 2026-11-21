/**
 * Where a startup continuation goes (goal port P8, P7 review L2): a goal's restart note goes
 * into the goal-agent session the sweep found cut off, and only a row from before several
 * sessions per goal falls back to the goal's first session (which has the goal's own id).
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import type { ScopeImporter } from "../import/scopeImporter";
import type { GoalConversations } from "../plan/goalConversation";
import type { RunSupervisor } from "../run/supervisor";
import type { ContinuationRequest } from "./continuation";
import { continuationDelivery } from "./continuationDelivery";

const unused = () => Effect.die(new Error("not used by these tests"));

const world = () => {
  const sent: {
    goalId: string;
    goalSessionId: string | undefined;
    text: string;
    fromBit: boolean | undefined;
  }[] = [];
  const conversations = {
    send: (input: Parameters<GoalConversations["Service"]["send"]>[0]) =>
      Effect.sync(() => {
        sent.push({
          goalId: input.goalId,
          goalSessionId: input.goalSessionId,
          text: input.text,
          fromBit: input.fromBit,
        });
        return {
          targetId: input.targetId,
          goalId: input.goalId,
          goalSessionId: input.goalSessionId ?? "",
          harnessSessionId: `ses_${input.goalSessionId ?? "none"}`,
          instanceId: "stub",
          providerId: "stub",
          modelId: "stub",
          conversation: "resumed" as const,
          priorUnavailable: false,
          note: "",
          acceptedAt: 0,
        };
      }),
  } as unknown as GoalConversations["Service"];
  const deliver = continuationDelivery({
    supervisor: {
      continueAttempt: unused,
    } as unknown as RunSupervisor["Service"],
    importer: { send: unused } as unknown as ScopeImporter["Service"],
    conversations,
    targetId: "acme",
    workspace: "/tmp/workspace",
    title: "bit: Acme",
  });
  return { sent, deliver };
};

const goalRequest = (
  subject: Extract<ContinuationRequest["subject"], { kind: "goal" }>,
): ContinuationRequest => ({
  subject,
  targetId: "acme",
  harnessSessionId: "ses_cut",
  harnessInstanceId: "claude-code",
  observed: "abandoned",
  detail: "cut off mid-turn",
  chainKey: "goal:goal-1",
  requestedAt: 0,
});

describe("continuation delivery: a goal's restart note", () => {
  test("goes into the goal-agent session that was cut off, not the goal's first, as bit's own note", async () => {
    const { sent, deliver } = world();
    const outcome = await Effect.runPromise(
      deliver({
        request: goalRequest({
          kind: "goal",
          goalId: "goal-1",
          goalSessionId: "gas_second",
        }),
        instruction: "[bit] This server restarted.",
      }),
    );
    expect(outcome._tag).toBe("dispatched");
    expect(sent).toEqual([
      {
        goalId: "goal-1",
        goalSessionId: "gas_second",
        text: "[bit] This server restarted.",
        fromBit: true,
      },
    ]);
  });

  test("on a row from before several sessions per goal, goes into the goal's first session (the goal's own id)", async () => {
    const { sent, deliver } = world();
    await Effect.runPromise(
      deliver({
        request: goalRequest({ kind: "goal", goalId: "goal-1" }),
        instruction: "[bit] This server restarted.",
      }),
    );
    expect(sent.map((each) => each.goalSessionId)).toEqual(["goal-1"]);
  });
});
