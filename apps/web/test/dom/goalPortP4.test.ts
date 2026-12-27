/**
 * Goal port P4, the P3 review's nits on the Planner tab's words: a round this server's stop
 * cut does not read like the operator's Stop round.
 *
 * Every assertion compares strings.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  STAGE_STOPPED_BY_OPERATOR,
  STAGE_STOPPED_BY_SERVER,
  type LiveItem,
  type RoundStageView,
} from "@bit/contracts";

import ChatItem from "../../src/lib/components/ChatItem.svelte";

import {
  agentStatus,
  roundEndWord,
  roundProgress,
} from "../../src/lib/plannerView.svelte";
import { planRoundView } from "../fakeServer";
import { mountInto, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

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
  safetyStops: [],
  check: null,
  recordedEnd: null,
  ...over,
});

describe("a round a server stop cut (goal port P4)", () => {
  test("reads as the server stopping, not as Stop round", () => {
    const cut = stage({ failure: STAGE_STOPPED_BY_SERVER });
    const round = planRoundView({ status: "interrupted", stages: [cut] });
    expect(roundEndWord(round)).toBe("server stopped");
    expect(roundProgress(round).startsWith("Server stopped · ")).toBe(true);
    expect(agentStatus(cut).word).toBe("cut by a server stop");
  });

  test("Stop round still reads as stopped", () => {
    const cut = stage({ failure: STAGE_STOPPED_BY_OPERATOR });
    const round = planRoundView({ status: "interrupted", stages: [cut] });
    expect(roundEndWord(round)).toBe("stopped");
    expect(roundProgress(round).startsWith("Stopped · ")).toBe(true);
    expect(agentStatus(cut).word).toBe("stopped");
  });
});

const line = (over: Partial<LiveItem>): LiveItem => ({
  _tag: "item",
  id: "activity:3",
  origin: "activity",
  sequence: null,
  kind: "turn.other",
  at: 1_793_000_000_000,
  attemptId: null,
  roundId: null,
  goalId: "goal_1",
  importId: null,
  headline: "bit",
  body: "bit told the goal agent this server had restarted mid-turn and asked it to finish only what you had asked in that turn.",
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
  ...over,
});

describe("a line of bit's own in a chat (goal port P4, L3)", () => {
  test("is labelled bit, not Harness, and the word is not repeated as its headline", () => {
    const one = mountInto(ChatItem, { item: line({}), narrated: true });
    mounted.push(one);
    const row = one.target.querySelector("li");
    expect(row?.querySelector(".what")?.textContent?.trim()).toBe("bit");
    // Said once: the label, then the line's words, and no "bit" headline between.
    expect(row?.querySelector(".sig")?.textContent?.trim()).toBe("bit");
    expect(row?.textContent).not.toContain("Harness");
  });

  test("a harness's own turn.other keeps its Harness label and headline", () => {
    const one = mountInto(ChatItem, {
      item: line({ headline: "shell", body: "ls" }),
      narrated: true,
    });
    mounted.push(one);
    const row = one.target.querySelector("li");
    expect(row?.querySelector(".what")?.textContent?.trim()).toBe("Harness");
    expect(row?.querySelector(".sig")?.textContent).toContain("shell");
  });

  test("in the record view too, bit's line says bit once", () => {
    const one = mountInto(ChatItem, { item: line({}), narrated: false });
    mounted.push(one);
    const row = one.target.querySelector("li");
    expect(row?.querySelector(".kind")?.textContent?.trim()).toBe("bit");
    expect(row?.querySelector(".headline")?.textContent?.trim()).toBe("");
  });
});
