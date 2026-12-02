/**
 * What bit does when a harness compacts a session (findings loop PC): the parts every
 * consumer of a session's narration shares.
 *
 * **One signal.** A live `compacted` marker carries the compaction's id and trigger
 * (`NarrationDetail`'s `marker` case): Claude Code's `compact_boundary`, Pi's
 * `compaction_end`. Whoever drains a session's narration — the run supervisor for a worker,
 * the goal conversations for a goal agent — reads it with {@link compactionOf}.
 *
 * **One record.** The consumer records it (`store.recordCompaction`) and acts only when the
 * insert was new, so a restart, a replay or a resumed stream never acts twice.
 *
 * **One message.** What is sent is `afterCompactionMessage` (`@bit/prompts`), built from the
 * registry of what a session must not lose. {@link compactionStep} decides, from the
 * attempt's count and the number it was started under, whether that message also asks the
 * worker to hand off — or whether the attempt, asked once already, is wound down instead.
 */
import type { DeliveryTiming, HarnessNarration } from "../harness/agentHarness";

/** A compaction as its harness's stream identified it. */
export interface NarratedCompaction {
  readonly id: string;
  readonly trigger: string;
  /**
   * It landed with no turn running (Pi after a run's end, a manual one on Claude Code): a
   * message into the session opens a turn, which a worker's run waits for and a goal
   * agent's conversation does not want — so each consumer decides.
   */
  readonly idle?: boolean | undefined;
}

/** The compaction a narration entry signals, when it is a live *compacted* marker. */
export const compactionOf = (
  entry: HarnessNarration,
): NarratedCompaction | undefined =>
  entry.detail._tag === "marker" && entry.detail.marker === "compacted"
    ? entry.detail.compaction
    : undefined;

/**
 * What a worker attempt's compaction comes to:
 *
 * - `state` — the post-compaction message, when its goal re-sends state;
 * - `hand_off` — the same message, ending with the request to end now with a handoff
 *   summary: its count has reached the number its goal hands an attempt off after, and its
 *   session has **taken no such request yet**;
 * - `wind_down` — its session took the request at an earlier compaction and it is still
 *   running, or the request has gone untaken for {@link HAND_OFF_BOUND} compactions: bit
 *   ends it through the wind-down path.
 *
 * "Asked" is the request having reached the session, not the count having reached the
 * number (PC fix 1, n1 and PC-2): a request the harness refused, or one still waiting in
 * Pi's queue when the next compaction came, is asked again with that compaction's message,
 * and the wind-down starts at a compaction after the session took one.
 *
 * **With an upper bound** (PC fix 2, R2-2; the operator's ruling): the request is made at
 * compaction N and again at N+1 and N+2 while untaken, and at compaction
 * N + {@link HAND_OFF_BOUND} the attempt is wound down whether or not its session took one.
 * Without it an attempt whose harness never hands the request over — on Pi every message
 * queued ahead of it costs one more compaction — had no end by this rule at all.
 *
 * An attempt already winding down is not asked twice: it gets the state message, which says
 * the wind-down still holds. One started before the setting existed has no number.
 */
export type CompactionStep = "state" | "hand_off" | "wind_down";

/**
 * How many compactions past its goal's number an attempt is wound down at, taken or not
 * (PC fix 2, R2-2): asked at N, N+1 and N+2, wound down at N+3.
 */
export const HAND_OFF_BOUND = 3;

export const compactionStep = (input: {
  /** The attempt's compactions on record, this one included. */
  readonly count: number;
  /** *Hand off after … compactions*, as stamped on the attempt; null when it has none. */
  readonly handOffAfter: number | null;
  readonly windingDown: boolean;
  /** Whether its session has taken a hand-off request, as the narration reported it. */
  readonly asked: boolean;
}): CompactionStep =>
  input.handOffAfter === null ||
  input.windingDown ||
  input.count < input.handOffAfter
    ? "state"
    : input.asked || input.count >= input.handOffAfter + HAND_OFF_BOUND
      ? "wind_down"
      : "hand_off";

/**
 * Whether a compaction leaves the hand-off request owed to its session: its count is at or
 * past the goal's number and the session has taken none. Recorded on the compaction's row
 * (`owed`) until a request is taken, which is what the views read "asked" from — also for a
 * compaction that sends none (an attempt winding down, a run that is over).
 */
export const handOffDue = (input: {
  readonly count: number;
  readonly handOffAfter: number | null;
  readonly asked: boolean;
}): boolean =>
  input.handOffAfter !== null &&
  input.count >= input.handOffAfter &&
  !input.asked;

/**
 * How the post-compaction message is delivered, on either driver, so that it reaches the
 * session **while it works and without costing it work**: at the next step boundary of the
 * turn in flight ({@link DeliveryTiming}'s `next_step`) — after the tool call in flight,
 * before the next model call. A queued message would wait for the whole turn, which for a
 * worker is the whole attempt: too late to help. A preemptive one cuts a Claude Code turn.
 */
export const COMPACTION_STEER_URGENCY: DeliveryTiming = "next_step";

/**
 * The slot the post-compaction message fills in its session (`PromptDelivery.slot`; PC fix
 * 1, PC-2): a newer one takes the place of one its harness has not taken yet, so on Pi —
 * one steer per step boundary — they never wait behind each other. The message says the
 * latest one holds, and is built from the session's state now, so the newer one loses
 * nothing the older one said.
 */
export const COMPACTION_SLOT = "after-compaction";
