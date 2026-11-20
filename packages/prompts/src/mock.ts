/**
 * The preview's mock data (A10 T5): sample scenarios that fill every variable and block.
 *
 * **They never read real goals.** A preview works before any goal or round exists, and it
 * renders what bit would send from built-in samples alone — a sample goal ("a single-use
 * coupon can be redeemed only once"), a sample round, a sample attempt. Each scenario is
 * built with the **same** value builders the server sends with, from mock inputs, so the
 * preview cannot drift from what is sent: only the inputs are invented.
 */
import type { PromptBriefId, PromptMoment } from "@bit/contracts";

import {
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
} from "@bit/contracts";

import { IMPORTER_DEFINITION_ID } from "./catalogue";
import { goalOpeningValues } from "./goalAgent";
import { importerOpeningValues } from "./importer";
import { mainOpeningValues, roundBriefValues } from "./round";
import { SCOPE_BLOCK_MARKER } from "./scope";
import type { RenderValues } from "./template";
import { workerBriefValues } from "./worker";

/** One sample a preview renders against. */
export interface PreviewScenario {
  readonly id: string;
  /** The picker's label. */
  readonly label: string;
  /** One line under the picker: what the sample is. */
  readonly detail: string;
  readonly values: RenderValues;
  /** The operator's words after the tag, for a moment that carries them. */
  readonly operatorMessage?: string | undefined;
}

const SAMPLE_TARGET = "bit_demo";
const SAMPLE_GOAL_ID = "goal-01hzx3";
const SAMPLE_GOAL =
  "A single-use coupon can be redeemed only once. Find out whether SAVE10 can be applied twice to one order or to two orders by the same buyer.";

/** A scope block in the renderer's own shape, for a sample target. */
export const SAMPLE_SCOPE_BLOCK = [
  SCOPE_BLOCK_MARKER,
  "In scope: shop.bit-demo.test and every subdomain; api.bit-demo.test (that host",
  "  only)",
  "Explicitly OUT of scope: payments.bit-demo.test (that host only)",
  "",
  "Discovering a host outside the in-scope list does not grant authorization.",
].join("\n");

/** A briefing in the shape `renderGoalBriefing` writes, short enough to read in a preview. */
const SAMPLE_BRIEFING = [
  "GOAL BRIEFING — goal-01hzx3",
  "",
  "OBJECTIVE (the broad aim; no single observation settles it)",
  SAMPLE_GOAL,
  "",
  "INTENTS (3)",
  "",
  "int-7 · closed · Is SAVE10 accepted on a second order by the same buyer?",
  "  obs-12 negative — second order refused with 409 coupon_used, cases: buyer-a, two",
  "  sequential orders",
  "int-8 · open · Do two concurrent redeem requests both succeed?",
  "int-9 · open · Does cancelling an order give the coupon back?",
  "",
  "OPEN QUESTIONS",
  "",
  "- coupon.redeem × concurrency: no observation yet",
  "- coupon.refund × cancellation: no observation yet",
].join("\n");

const IMPORTER_MESSAGE =
  "The policy page lists a few extra hosts at the bottom, please check those too.";

/** The scenarios for one definition moment. Empty for one no preview has samples for. */
export const definitionScenarios = (
  definitionId: string,
  moment: PromptMoment,
): readonly PreviewScenario[] => {
  if (definitionId === IMPORTER_DEFINITION_ID && moment === "opening") {
    const two = [
      "https://bounty.bit-demo.test/scope",
      "https://bounty.bit-demo.test/policy",
    ];
    return [
      {
        id: "two-pages",
        label: "Two pages",
        detail: "Two program pages pasted into the form, no message.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: two,
        }),
      },
      {
        id: "one-page",
        label: "One page",
        detail: "One program page and the operator's first message.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: two.slice(0, 1),
          message: IMPORTER_MESSAGE,
        }),
        operatorMessage: IMPORTER_MESSAGE,
      },
      {
        id: "no-pages",
        label: "No pages yet",
        detail: "Opened from the composer with a message and no pages.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: [],
          message: "Start with\nhttps://bounty.bit-demo.test/scope",
        }),
        operatorMessage: "Start with\nhttps://bounty.bit-demo.test/scope",
      },
      {
        id: "earlier-session",
        label: "Continuing an earlier session",
        detail:
          "A fresh session for a conversation whose earlier session was given pages.",
        values: importerOpeningValues({
          targetName: SAMPLE_TARGET,
          links: [],
          earlierPages: two,
          message: IMPORTER_MESSAGE,
        }),
        operatorMessage: IMPORTER_MESSAGE,
      },
    ];
  }
  if (definitionId === IMPORTER_DEFINITION_ID) {
    return [
      {
        id: "message",
        label: "A later message",
        detail: "The operator's message, after bit's framing if there is any.",
        values: { variables: {}, blocks: {} },
        operatorMessage: IMPORTER_MESSAGE,
      },
    ];
  }
  if (definitionId === GOAL_AGENT_DEFINITION_ID && moment === "opening") {
    const message = "Where do we stand on the coupon?";
    return [
      {
        id: "sample-goal",
        label: "Sample goal",
        detail: "Sample goal · a single-use coupon can be redeemed only once.",
        values: goalOpeningValues({
          goalId: SAMPLE_GOAL_ID,
          targetName: SAMPLE_TARGET,
          objective: SAMPLE_GOAL,
        }),
        operatorMessage: message,
      },
    ];
  }
  if (definitionId === GOAL_AGENT_DEFINITION_ID) {
    return [
      {
        id: "message",
        label: "After a restart",
        detail: "The operator's first message after this server restarted.",
        values: { variables: {}, blocks: {} },
        operatorMessage: "Are you still there?",
      },
    ];
  }
  if (definitionId === MAIN_AGENT_DEFINITION_ID && moment === "opening") {
    const round = {
      goalId: SAMPLE_GOAL_ID,
      budget: 5,
      briefing: SAMPLE_BRIEFING,
    };
    return [
      {
        id: "sample-round",
        label: "Sample round",
        detail: "Sample goal · round 4, with the target's scope.",
        values: mainOpeningValues({ ...round, scopeBlock: SAMPLE_SCOPE_BLOCK }),
      },
      {
        id: "steered-round",
        label: "Opened by a steer",
        detail: "A round the goal agent opened to carry out an instruction.",
        values: mainOpeningValues({
          ...round,
          scopeBlock: SAMPLE_SCOPE_BLOCK,
          directive:
            "Look at whether two concurrent redeem requests both succeed before anything else.",
        }),
      },
      {
        id: "no-scope",
        label: "Nothing in scope",
        detail: "A target with nothing in scope yet: no scope block.",
        values: mainOpeningValues(round),
      },
    ];
  }
  return [];
};

/** The scenarios for one brief. */
export const briefScenarios = (
  id: PromptBriefId,
): readonly PreviewScenario[] => {
  if (id === "planner-round") {
    return [
      {
        id: "sample-round",
        label: "Sample round",
        detail: "Sample goal · round 4: three intents, one observation.",
        values: roundBriefValues({ briefing: SAMPLE_BRIEFING }),
      },
    ];
  }
  const question =
    "Can SAVE10 be redeemed twice by sending both redeem requests at once?";
  return [
    {
      id: "fresh-attempt",
      label: "Fresh attempt",
      detail: "Sample goal · a worker claims int-8.",
      values: workerBriefValues({ question, scopeBlock: SAMPLE_SCOPE_BLOCK }),
    },
    {
      id: "continued-attempt",
      label: "Continuing an interrupted attempt",
      detail: "The attempt before this one was cut off by a restart.",
      values: workerBriefValues({
        question,
        scopeBlock: SAMPLE_SCOPE_BLOCK,
        continuationNote:
          "You are continuing attempt att-31 on this intent, which this server's restart interrupted.\n\nWhat it did, from the harness's own transcript:\n\nSent two concurrent POST /coupons/SAVE10/redeem requests; both answered 200.",
      }),
    },
  ];
};
