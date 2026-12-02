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
import type { HarnessNarration, SteerUrgency } from "../harness/agentHarness";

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
 *   summary: this is the compaction its goal hands an attempt off after;
 * - `wind_down` — it was asked at an earlier compaction and is still running: bit ends it
 *   through the wind-down path.
 *
 * An attempt already winding down is not asked twice: it gets the state message, which says
 * the wind-down still holds. One started before the setting existed has no number.
 */
export type CompactionStep = "state" | "hand_off" | "wind_down";

export const compactionStep = (input: {
  /** The attempt's compactions on record, this one included. */
  readonly count: number;
  /** *Hand off after … compactions*, as stamped on the attempt; null when it has none. */
  readonly handOffAfter: number | null;
  readonly windingDown: boolean;
}): CompactionStep =>
  input.handOffAfter === null ||
  input.windingDown ||
  input.count < input.handOffAfter
    ? "state"
    : input.count === input.handOffAfter
      ? "hand_off"
      : "wind_down";

/**
 * How the post-compaction message is delivered, per driver, so that it reaches the session
 * **while it works and without costing it work**:
 *
 * - Pi: `preemptive` is its `steer`, taken at the next step boundary — after the tool call in
 *   flight, before the next model call. Its `queued` (`follow_up`) would wait for the run
 *   to finish, which is too late to help.
 * - Claude Code: `queued` is folded in at the next boundary of the turn in flight. Its
 *   `preemptive` (Send now) ends the turn and throws its work in flight away.
 */
export const compactionSteerUrgency = (driver: string): SteerUrgency =>
  driver === "pi" ? "preemptive" : "queued";
