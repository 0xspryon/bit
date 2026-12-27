/**
 * Triage as the browser reads it (findings loop F4): one stored claim as a
 * {@link TriageView}. Pure: the routes and the intent views do the reading.
 */
import type { TriageRunView, TriageView } from "@bit/contracts";

import type { StoredTriage, StoredTriageRun } from "../persistence/triageStore";

/** One run of the triager, as its claim's view lists it. */
export const triageRunView = (run: StoredTriageRun): TriageRunView => ({
  runId: run.runId,
  number: run.number,
  trigger: run.trigger,
  sessionId: run.harnessSessionId,
  instanceId: run.instanceId,
  ...(run.driver === null ? {} : { driver: run.driver }),
  model: run.model,
  thinking: run.thinking,
  startedAt: run.startedAt,
  endedAt: run.endedAt,
  verdict: run.verdict,
  cause: run.cause,
  reason: run.reason,
});

/** One claim with its runs. */
export const triageView = (triage: StoredTriage): TriageView => ({
  triageId: triage.triageId,
  // Only when it is a result (findings loop F5): an observation's claim is the default.
  ...(triage.subject === "result" ? { subject: "result" as const } : {}),
  observationId: triage.observationId,
  attemptId: triage.attemptId,
  intentId: triage.intentId,
  goalId: triage.goalId,
  status: triage.status,
  cause: triage.cause,
  reason: triage.reason,
  decidedBy: triage.decidedBy,
  dismissal: triage.dismissal,
  testedClaim: triage.testedClaim,
  resultLine: triage.resultLine,
  requests: triage.requests,
  runs: triage.runs.map(triageRunView),
  ...(triage.uncheckedAt === null ? {} : { uncheckedAt: triage.uncheckedAt }),
  createdAt: triage.createdAt,
  updatedAt: triage.updatedAt,
});

/**
 * Whether a claim holds its intent open: pending, or still with the triager. One bit gave up
 * checking in YOLO mode holds nothing.
 */
export const holdsIntent = (
  triage: Pick<StoredTriage, "status" | "uncheckedAt">,
): boolean =>
  triage.uncheckedAt === null &&
  (triage.status === "pending" || triage.status === "running");
