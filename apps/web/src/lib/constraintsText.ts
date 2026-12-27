/**
 * The words of the Constraints page (surface tree ST3b-2): who proposed a rule, how it was
 * decided, what approving it does, which nodes a typed path completes to, and which rules a
 * search keeps. Pure, so the page and its tests read the same strings.
 */
import {
  WHOLE_TARGET_LABEL,
  type ConstraintGroup,
  type ConstraintView,
  type HarnessInstanceView,
} from "@bit/contracts";

import { modelNameIn } from "./modelNames";

/**
 * "Written by you" for the operator's rule, "Proposed by worker Haiku" for a worker's, and
 * the goal agent for one it saved from the operator's message.
 */
export const proposedBy = (
  constraint: ConstraintView,
  harnesses: readonly HarnessInstanceView[],
): string => {
  const proposer = constraint.proposer;
  if (constraint.fromChat !== undefined)
    return `You said in ${constraint.fromChat.goalTitle ?? constraint.fromChat.goalId}`;
  if (proposer === null) return "Written by you";
  if (proposer.model === null || proposer.model === "")
    return "Proposed by a worker";
  return `Proposed by worker ${modelNameIn(harnesses, { instanceId: proposer.harness }, proposer.model)}`;
};

/**
 * The constraint an attempt ended blocked by, as its end says it: the rule as it reads now,
 * or "a deleted constraint" for one the operator deleted since.
 */
export const endConstraintWords = (constraint: {
  readonly id: string;
  readonly rule: string | null;
}): string =>
  constraint.rule === null ? "a deleted constraint" : `“${constraint.rule}”`;

/** How an approved worker's rule was approved. */
export const decisionWords = (constraint: ConstraintView): string =>
  constraint.decidedBy === "butler"
    ? "approved by the butler"
    : "approved by you";

/** The start of a rule, for a dialog that quotes it. */
export const ruleStart = (rule: string, chars = 140): string => {
  const line = rule.replace(/\s+/g, " ").trim();
  return line.length <= chars ? line : `${line.slice(0, chars).trimEnd()}…`;
};

/** "1 worker", "3 workers". */
const workers = (count: number): string =>
  `${String(count)} worker${count === 1 ? "" : "s"}`;

/** "1 intent", "2 intents". */
export const intentsCount = (count: number): string =>
  `${String(count)} intent${count === 1 ? "" : "s"}`;

/** Where a rule reaches, in a sentence: "/admin and below", or the whole target. */
const reachWords = (nodePath: string | null): string =>
  nodePath === null
    ? "every agent on this target"
    : `every agent on ${nodePath} and below`;

/** What approving a waiting rule does, and to how many running workers. */
export const approvalNote = (constraint: ConstraintView): string =>
  constraint.runningReached === 0
    ? `Approving it gives it to ${reachWords(constraint.nodePath)}. No worker is running there now.`
    : `Approving it gives it to ${reachWords(constraint.nodePath)}, and steers the ${workers(constraint.runningReached)} running there.`;

/** What saving an edit of an approved rule does. */
export const editNote = (constraint: ConstraintView): string =>
  constraint.runningReached === 0
    ? `Saving changes what ${reachWords(constraint.nodePath)} is given. No worker is running there now.`
    : `Saving changes what ${reachWords(constraint.nodePath)} is given, and tells the ${workers(constraint.runningReached)} running there.`;

/**
 * Why a rule waits for the operator: its goal ended before its butler judged it (ST3c, L6),
 * the butler marked it a duplicate, it is a policy rule, or the butler was not sure of it.
 */
export const waitingReason = (constraint: ConstraintView): string =>
  constraint.sentBy === "goal_end"
    ? "Its goal ended before its butler judged it, so it came to you to decide."
    : constraint.duplicateOf !== null
      ? "The butler judged this a duplicate of an approved rule and marked it for you to discard."
      : constraint.kind === "policy"
        ? "Sent to you because it is a policy rule: only you approve those."
        : "The butler sent it to you to decide.";

/** The reason a discarded duplicate is rejected with: the route requires one. */
export const duplicateReason = (constraint: ConstraintView): string =>
  constraint.duplicateOf === null
    ? "A duplicate of an approved constraint."
    : `A duplicate of approved constraint ${constraint.duplicateOf.id}.`;

/** How many proposals are still with a butler, as the Approved tab's aside says it. */
export const withButlerWords = (count: number): string =>
  count === 0
    ? ""
    : count === 1
      ? "1 more is with its goal's butler"
      : `${String(count)} more are with their goal's butler`;

/** One choice of the node field: a node's path, or the whole target (`path: null`). */
export interface NodeChoice {
  readonly path: string | null;
  readonly label: string;
}

/**
 * What the node field offers for what is typed: the whole target first, then the node paths
 * that hold every typed word, in tree order.
 */
export const nodeChoices = (
  nodePaths: readonly string[],
  typed: string,
  limit = 8,
): readonly NodeChoice[] => {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = nodePaths.filter((path) => {
    const low = path.toLowerCase();
    return words.every((word) => low.includes(word));
  });
  return [
    { path: null, label: WHOLE_TARGET_LABEL },
    ...matching.slice(0, limit).map((path) => ({ path, label: path })),
  ];
};

const searchText = (
  constraint: ConstraintView,
  harnesses: readonly HarnessInstanceView[],
): string =>
  [
    constraint.rule,
    constraint.why ?? "",
    constraint.kind,
    constraint.nodePath ?? WHOLE_TARGET_LABEL,
    proposedBy(constraint, harnesses),
    // Under the words this line had before A26 too, so either finds it.
    constraint.fromChat === undefined
      ? ""
      : `saved by the goal agent, from your message ${constraint.fromChat.words}`,
    constraint.proposer?.goalTitle ?? "",
    constraint.proposer?.intentQuestion ?? "",
    ...constraint.evidence.map((each) => each.ref),
  ]
    .join("\n")
    .toLowerCase();

/** The rules a search keeps: every word of the query, anywhere in what the row shows. */
export const matchingConstraints = (
  constraints: readonly ConstraintView[],
  query: string,
  harnesses: readonly HarnessInstanceView[],
): readonly ConstraintView[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return constraints;
  return constraints.filter((constraint) => {
    const text = searchText(constraint, harnesses);
    return words.every((word) => text.includes(word));
  });
};

/** The groups a search keeps, each with the rules that match; a group left empty is dropped. */
export const matchingGroups = (
  groups: readonly ConstraintGroup[],
  query: string,
  harnesses: readonly HarnessInstanceView[],
): readonly ConstraintGroup[] =>
  groups
    .map((group) => ({
      nodePath: group.nodePath,
      constraints: matchingConstraints(group.constraints, query, harnesses),
    }))
    .filter((group) => group.constraints.length > 0);
