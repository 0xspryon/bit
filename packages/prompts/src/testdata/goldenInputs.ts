/**
 * The sample inputs the golden files were rendered from.
 *
 * Each golden file under `golden/` is what bit's **old** assembler (the TypeScript builder
 * this package replaced in slice 3) produced for one of these inputs, captured before that
 * builder was removed. `golden.test.ts` renders bit's built-in templates for the same input
 * and checks that, with the tag taken off, the bytes are the same — the brief's rule that
 * porting onto templates changes nothing but the wrapper.
 *
 * The scope block is the one `renderScopeBlock` writes for the audience, not a copy of it, so
 * a golden file shows what an agent really reads (contexts2).
 */
import type { ImporterPromptInput } from "../importer";
import type { StageMessageInput } from "../catalogue";
import type { RoundPromptInput } from "../round";
import type { IntentKindBrief } from "../sessionState";
import { renderScopeBlock, type ScopeAudience } from "../scope";
import type { WorkerBriefInput } from "../worker";

const scopeFor = (audience: ScopeAudience): string =>
  renderScopeBlock({
    audience,
    scope: {
      entries: (
        [
          ["in", "subtree", "acme.test"],
          ["out", "host", "pay.acme.test"],
        ] as const
      ).map(([effect, kind, value], index) => ({
        entryId: `ent_${String(index)}`,
        targetId: "target-1",
        effect,
        kind,
        value,
        source: "operator",
        note: null,
        createdAt: 1_000,
      })),
      hostLabels: [],
      assetLabels: [],
    },
  }) ?? "";

/** The block as a planner stage gets it, and as a worker does. */
export const SCOPE = scopeFor("planner");
export const WORKER_SCOPE = scopeFor("worker");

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
    scopeBlock: WORKER_SCOPE,
  },
  continued: {
    question: "Does /redeem accept a coupon twice?",
    scopeBlock: WORKER_SCOPE,
    continuationNote:
      "You are continuing attempt att-1.\n\nIt sent two requests.",
  },
  "continued-no-scope": {
    question: "Q?",
    continuationNote: "You are continuing attempt att-1.",
  },
};

/** A finding intent whose claim reached a service and files behind the endpoint (contexts3). */
export const FINDING_THAT_REACHED: IntentKindBrief = {
  intentId: "int_ssrf",
  kind: "finding",
  markers: [
    {
      id: "P1",
      kind: "present",
      text: "The preview's body is the print room's tag page.",
    },
    { id: "A1", kind: "absent", text: "The preview answers 400." },
    {
      id: "N1",
      kind: "negative_control",
      text: "The preview of the shop's own page works.",
    },
  ],
  linkedIntentIds: ["int_previews"],
  reached: [
    'ctx_7c1 · internal_service "print room" · 127.0.0.1:4310 · observed · impact demonstrated · through POST lab.example:443/api/previews, GET lab.example:443/shop/out (unproven) · there: GET /tags/{id} · obs_000064 (impact), obs_000061 (reached)',
    'ctx_7c2 · internal_service "database" · 127.0.0.1:5432 · suspected · impact unknown · through ctx_7c1 (print room) · obs_000064 (suggests it)',
  ],
};
