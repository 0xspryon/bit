/**
 * The words of the Facts page (A11, findings loop F2): who saved a fact, and which facts a
 * search keeps. Pure, so the page and its tests read the same strings.
 */
import type { FactAgentView, FactView } from "@bit/contracts";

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

/** {@link agentName} at the start of a sentence. */
export const agentNameCapital = (agent: FactAgentView): string => {
  const name = agentName(agent);
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
};

/** "Saved by Worker 2" for an agent's fact, "Written by you" for the operator's. */
export const savedBy = (fact: FactView): string =>
  fact.agent === null ? "Written by you" : `Saved by ${agentName(fact.agent)}`;

/**
 * Who saved a set of facts, one name per agent (F2 review 1, N3) — per **attempt** for a
 * worker, never per label: "Worker 1" is a place in one intent's chain, so two workers of two
 * intents are both "Worker 1". A worker is named with its intent; two that still read the
 * same get their attempt number, and two that still do — two intents whose questions start
 * alike — the end of their intent's id, which is in the intent's address.
 */
export const savedByNames = (facts: readonly FactView[]): readonly string[] => {
  const agents = new Map<string, FactAgentView | null>();
  for (const fact of facts) {
    const agent = fact.agent;
    agents.set(
      agent === null
        ? "operator"
        : agent.role === "worker"
          ? `worker:${agent.attemptId ?? agent.harnessSessionId ?? ""}`
          : `${agent.role}:${agent.harnessSessionId ?? agent.goalId ?? ""}`,
      agent,
    );
  }
  let named = [...agents.values()].map((agent) => ({
    agent,
    name:
      agent === null
        ? "you"
        : agent.role !== "worker"
          ? agentNameCapital(agent)
          : `${agentNameCapital(agent)} on “${factStart(agent.intentQuestion ?? agent.intentId ?? "an intent", 40)}”`,
  }));
  /** Adds `more` to the names several workers share. */
  const apart = (more: (agent: FactAgentView) => string | undefined) => {
    named = named.map(({ agent, name }) => {
      const extra =
        agent !== null &&
        agent.role === "worker" &&
        named.filter((each) => each.name === name).length > 1
          ? more(agent)
          : undefined;
      return { agent, name: extra === undefined ? name : `${name}${extra}` };
    });
  };
  apart((agent) =>
    agent.attemptNumber === null
      ? undefined
      : `, attempt ${String(agent.attemptNumber)}`,
  );
  apart((agent) =>
    agent.intentId === null
      ? undefined
      : ` (intent …${agent.intentId.slice(-6)})`,
  );
  return named.map((each) => each.name);
};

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
      fact.agent === null ? "written by you" : agentName(fact.agent),
      fact.agent?.goalTitle ?? "",
      fact.agent?.intentQuestion ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
};
