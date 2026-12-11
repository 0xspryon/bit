/**
 * "Parked now" (findings loop F6c), said once.
 *
 * A worker is **parked** when its turn ended while a report of its intent was in flight:
 * bit ended its session and kept the intent for it. `attempts.parked_at` records that it
 * happened and is never cleared, so the column alone says only that an attempt *was*
 * parked. It is parked **now** while all three hold:
 *
 * - `parked_at` is set;
 * - the attempt has settled (its status is not `running`);
 * - it still holds its intent's claim.
 *
 * The wake hands the claim to a continuing attempt, a Stop and a goal's end release it,
 * and each of those ends the park without touching the column. Every reader of "parked
 * now" — the caps, the wake, the claim's refusal, the page — goes through the fragment or
 * the helper below, so the rule changes in one place.
 */

/**
 * "This intent's worker is parked now", as SQL over a row of `intents` (the table under
 * its own name). The attempt it is parked as is `intents.claimed_by_attempt_id`.
 */
export const INTENT_WORKER_PARKED_SQL = `(intents.status = 'claimed' AND EXISTS (
    SELECT 1 FROM attempts AS parked_holder
    WHERE parked_holder.id = intents.claimed_by_attempt_id
      AND parked_holder.parked_at IS NOT NULL
      AND parked_holder.status <> 'running'))`;

/** Whether `attempt` is parked now on `intent`: the same rule over two rows already read. */
export const isParkedNow = (
  attempt: {
    readonly id: string;
    readonly parked_at: number | null;
    readonly status: string;
  },
  intent: {
    readonly status: string;
    readonly claimedByAttemptId: string | null;
  },
): boolean =>
  attempt.parked_at !== null &&
  attempt.status !== "running" &&
  intent.status === "claimed" &&
  intent.claimedByAttemptId === attempt.id;

/**
 * The history event of a wake that had a place and still could not start (F6c fix 1, L2):
 * `{ attemptId, reason, detail, reports }`, recorded once while its sentence stays the
 * same. The goal loop tries the wake again on its own timer, and the page reads from this
 * event why the worker is still parked.
 */
export const WAKE_WAITING_KIND = "intent.wake.waiting";

/**
 * What Stop worker… answers on an attempt that **was** parked and cannot be stopped as a
 * parked one now (F6c fix 1, n3), in the operator's words. A parked attempt is not
 * running, so the running-attempt sentence ("nothing is running under …; if its row still
 * says 'running' …") fits none of these:
 *
 * - it was **stopped already** — a second Stop, or the goal's end released it;
 * - it is **still parked** and the stop could not be recorded just now;
 * - it is **no longer parked**: bit woke its session meanwhile, or its claim was let go.
 */
export const parkedStopRefusal = (
  attempt: {
    readonly id: string;
    readonly parked_at: number | null;
    readonly status: string;
    readonly stopped_at: number | null;
    readonly stopped_by: string | null;
  },
  intent: {
    readonly status: string;
    readonly claimedByAttemptId: string | null;
  },
): string | undefined => {
  if (attempt.parked_at === null || attempt.status === "running")
    return undefined;
  if (attempt.stopped_at !== null)
    return `This parked worker was already stopped${attempt.stopped_by === "operator" ? " by you" : ""}: its stop is recorded, and its intent was handed back. Nothing more was stopped, and your reason was not recorded.`;
  if (isParkedNow(attempt, intent))
    return "This worker is parked, and bit could not record its stop just now. Nothing was stopped: try again, and look at the server's log if it fails again.";
  return `This worker is no longer parked: bit woke its session meanwhile, or its intent was handed on. Nothing was stopped under ${attempt.id}. If a worker of the intent runs now, stop that one.`;
};
