/**
 * The words of the Facts page (A11, findings loop F2): who saved a fact, and which facts a
 * search keeps. Pure, so the page and its tests read the same strings.
 */
import type { FactAgentView, FactGroup, FactView } from "@bit/contracts";

/** The agent as the page names it: "Worker 2", "the planner", "a challenger", "the goal agent". */
export const agentName = (agent: FactAgentView): string => {
  switch (agent.role) {
    case "worker":
      return agent.workerNumber === null
        ? "a worker"
        : `Worker ${String(agent.workerNumber)}`;
    case "main":
      return "the planner";
    case "challenger":
      return "a challenger";
    case "goal":
      return "the goal agent";
  }
};

/**
 * "Saved by Worker 2" for an agent's fact, "Written by you" for the operator's, and "You said
 * in <goal>" for one the goal agent saved from their message.
 */
export const savedBy = (fact: FactView): string =>
  fact.fromChat !== undefined
    ? `You said in ${fact.fromChat.goalTitle ?? fact.fromChat.goalId}`
    : fact.agent === null
      ? "Written by you"
      : `Saved by ${agentName(fact.agent)}`;

/** How an approved agent fact was approved: as written, or with the operator's wording. */
export const approvalWords = (fact: FactView): string =>
  fact.approvedWithEdits
    ? "approved by you, with your edits"
    : "approved by you";

/** The start of a fact, for a dialog that quotes it. */
export const factStart = (body: string, chars = 140): string => {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length <= chars ? line : `${line.slice(0, chars).trimEnd()}…`;
};

/** The facts a search keeps: every word of the query, anywhere in what the row shows. */
export const matchingFacts = (
  facts: readonly FactView[],
  query: string,
): readonly FactView[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return facts;
  return facts.filter((fact) => {
    const text = [
      fact.body,
      fact.why ?? "",
      fact.source?.observationId ?? "",
      savedBy(fact),
      // Under the words this line had before A26 too, so either finds it.
      fact.fromChat === undefined
        ? ""
        : `saved by the goal agent, from your message ${fact.fromChat.words}`,
      fact.agent?.goalTitle ?? "",
      fact.agent?.intentQuestion ?? "",
      fact.nodePath ?? "",
      fact.contradicted === null
        ? ""
        : `contradicted ${fact.contradicted.reason}`,
    ]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
};

/** The groups a search keeps (surface tree ST4): each node's matching facts, empty nodes dropped. */
export const matchingGroups = (
  groups: readonly FactGroup[],
  query: string,
): readonly FactGroup[] =>
  groups
    .map((group) => ({
      nodePath: group.nodePath,
      facts: matchingFacts(group.facts, query),
    }))
    .filter((group) => group.facts.length > 0);

/** A node field's text as the request's node: blank is the whole target. */
export const factNodeOf = (text: string): string | null => {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
};
