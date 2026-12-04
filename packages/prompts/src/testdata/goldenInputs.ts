/**
 * The sample inputs the golden files were rendered from.
 *
 * Each golden file under `golden/` is what bit's **old** assembler (the TypeScript builder
 * this package replaced in slice 3) produced for one of these inputs, captured before that
 * builder was removed. `golden.test.ts` renders bit's built-in templates for the same input
 * and checks that, with the tag taken off, the bytes are the same — the brief's rule that
 * porting onto templates changes nothing but the wrapper.
 */
import type { ImporterPromptInput } from "../importer";
import type { StageMessageInput } from "../catalogue";
import type { RoundPromptInput } from "../round";
import type { WorkerBriefInput } from "../worker";

export const SCOPE = [
  "[Authorized testing scope — highest priority]",
  "In scope: acme.test and every subdomain",
  "Explicitly OUT of scope: pay.acme.test (that host only)",
  "",
  "Discovering a host outside the in-scope list does not grant authorization.",
  "Do not derive intents for it.",
].join("\n");

export const IMPORTER_OPENINGS: Readonly<Record<string, ImporterPromptInput>> =
  {
    "one-link": { targetName: "Acme Corp", links: ["https://h1.test/acme"] },
    "two-links": {
      targetName: "Acme Corp",
      links: ["https://h1.test/acme", "https://acme.test/policy"],
    },
    "three-links-message": {
      targetName: "Acme Corp",
      links: ["https://a.test/1", "https://a.test/2", "https://a.test/3"],
      message: "Please also check the wildcard rules.\nThanks.",
    },
    "one-link-message": {
      targetName: "acme",
      links: ["https://h1.test/acme"],
      message: "go",
    },
    "no-links-message": {
      targetName: "Acme Corp",
      links: [],
      message: "Start here:\nhttps://h1.test/acme",
    },
    "no-links-earlier": {
      targetName: "Acme Corp",
      links: [],
      earlierPages: ["https://h1.test/acme", "https://acme.test/policy"],
      message: "Did you get the API hosts?",
    },
  };

export const OPERATOR_MESSAGE = "are you still there?\nline two";

export const GOAL_OPENING = {
  goalId: "goal-abc",
  targetName: "Acme Corp",
  objective: "A single-use coupon can be redeemed only once.",
  message: "What is running?",
};

export const ROUNDS: Readonly<Record<string, RoundPromptInput>> = {
  plain: { goalId: "goal-abc", budget: 5, briefing: "BRIEFING\nline 2" },
  "with-scope": {
    goalId: "goal-abc",
    budget: 3,
    briefing: "BRIEFING",
    scopeBlock: SCOPE,
  },
  "with-directive": {
    goalId: "goal-abc",
    budget: 1,
    briefing: "BRIEFING",
    directive: "Look at the refund path first.",
  },
  "with-both": {
    goalId: "goal-abc",
    budget: 12,
    briefing: "BRIEFING",
    scopeBlock: SCOPE,
    directive: "Look at the refund path first.\nThen the coupon.",
  },
  "empty-briefing": { goalId: "goal-abc", budget: 5, briefing: "" },
};

/** One stage of a chain per entry (goal-loop slice 4a). */
export const STAGES: Readonly<Record<string, StageMessageInput>> = {
  "challenger-first": {
    role: "challenger",
    first: true,
    round: { goalId: "goal-abc", budget: 3, briefing: "BRIEFING" },
    challenger: { stage: 1, challengerBrief: "Look at the refund path." },
    drafts: "",
  },
  "challenger-later": {
    role: "challenger",
    first: false,
    round: {
      goalId: "goal-abc",
      budget: 3,
      briefing: "BRIEFING",
      scopeBlock: SCOPE,
    },
    challenger: { stage: 2, challengerBrief: "Narrow each draft." },
    drafts: "## Stage 1 · challenger · 1 draft\n\n### drf_1\nThesis: T",
  },
  "main-last": {
    role: "main",
    first: false,
    round: { goalId: "goal-abc", budget: 2, briefing: "BRIEFING" },
    drafts: "## Stage 1 · challenger · no drafts",
  },
};

/** The butler's stage (surface tree ST3b-1): its opening over an inbox, with and without a scope. */
export const BUTLERS: Readonly<Record<string, StageMessageInput>> = {
  plain: {
    role: "butler",
    first: true,
    round: { goalId: "goal-abc", budget: 3, briefing: "INBOX" },
    drafts: "",
  },
  "with-scope-and-facts": {
    role: "butler",
    first: true,
    round: {
      goalId: "goal-abc",
      budget: 3,
      briefing: "INBOX",
      scopeBlock: SCOPE,
      facts: [
        {
          id: "fact_golden",
          body: "There are two test accounts.",
          nodePath: null,
          contradicted: null,
        },
      ],
    },
    drafts: "",
  },
};

export const WORKERS: Readonly<Record<string, WorkerBriefInput>> = {
  bare: { question: "Does /redeem accept a coupon twice?" },
  "with-scope": {
    question: "Does /redeem accept a coupon twice?",
    scopeBlock: SCOPE,
  },
  continued: {
    question: "Does /redeem accept a coupon twice?",
    scopeBlock: SCOPE,
    continuationNote:
      "You are continuing attempt att-1.\n\nIt sent two requests.",
  },
  "continued-no-scope": {
    question: "Q?",
    continuationNote: "You are continuing attempt att-1.",
  },
};
