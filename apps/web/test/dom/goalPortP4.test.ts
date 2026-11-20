/**
 * Goal port P4, the P3 review's nits on the Planner tab's words: a round this server's stop
 * cut does not read like the operator's Stop round.
 *
 * Every assertion compares strings.
 */
import { describe, expect, test } from "bun:test";

import {
  STAGE_STOPPED_BY_OPERATOR,
  STAGE_STOPPED_BY_SERVER,
  type RoundStageView,
} from "@bit/contracts";

import {
  roundEndWord,
  roundProgress,
  stageWord,
} from "../../src/lib/plannerView.svelte";
import { planRoundView } from "../fakeServer";

const stage = (over: Partial<RoundStageView>): RoundStageView => ({
  stage: 1,
  kind: "main",
  definitionId: "main-agent",
  brief: "",
  requested: { harness: null, model: null, thinking: null },
  ran: null,
  status: "interrupted",
  failure: null,
  harnessSessionId: "ses_1",
  startedAt: 1,
  endedAt: 2,
  drafts: 0,
  suggestions: 0,
  given: { drafts: 0, suggestions: 0 },
  messageChars: 1_000,
  ...over,
});

describe("a round a server stop cut (goal port P4)", () => {
  test("reads as the server stopping, not as Stop round", () => {
    const cut = stage({ failure: STAGE_STOPPED_BY_SERVER });
    const round = planRoundView({ status: "interrupted", stages: [cut] });
    expect(roundEndWord(round)).toBe("server stopped");
    expect(roundProgress(round).startsWith("Server stopped · ")).toBe(true);
    expect(stageWord(cut)).toBe("cut by a server stop");
  });

  test("Stop round still reads as stopped", () => {
    const cut = stage({ failure: STAGE_STOPPED_BY_OPERATOR });
    const round = planRoundView({ status: "interrupted", stages: [cut] });
    expect(roundEndWord(round)).toBe("stopped");
    expect(roundProgress(round).startsWith("Stopped · ")).toBe(true);
    expect(stageWord(cut)).toBe("stopped");
  });
});
