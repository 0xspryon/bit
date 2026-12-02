/**
 * How long an agent asked to wind down has before it is stopped by force (slice 6d).
 *
 * A reference with the operator's default, so the two places that run that clock read one
 * value: the goals' wind-down (`plan/goalWindDown.ts`: Pause, End, completion) and the run
 * supervisor's own wind-down of an attempt that compacted past its goal's number (findings
 * loop PC). The server provides its configured window (`GOAL_WIND_DOWN_MS`); a suite makes
 * it short.
 */
import { Context } from "effect";

/** The window's default: five minutes, the operator's decision. */
export const WIND_DOWN_MS = 300_000;

/** The wind-down window, in milliseconds. */
export const WindDownWindow = Context.Reference<number>(
  "bit/run/WindDownWindow",
  {
    defaultValue: () => WIND_DOWN_MS,
  },
);

/** A window in whole minutes, at least one: what a wind-down request says. */
export const windowMinutes = (windowMs: number): number =>
  Math.max(1, Math.round(windowMs / 60_000));
