/**
 * How the app says a date (bug-forge C2 fix 1, build 3): the design's "today 09:24",
 * "yesterday 18:02", then a short date — one formatter for every screen, with the full date
 * and time on hover ({@link fullDateText}, `When.svelte`).
 *
 * `now` is a parameter everywhere so a test can hold the day still, and so a function meant
 * to be pure reads no clock of its own.
 */

/** "09:24": a time of day on the 24-hour clock, in the reader's locale. */
export const clockText = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/** Midnight of `date`'s own day, local time. */
const dayStart = (date: Date): number =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Whole local days from `at` to `now`: 0 today, 1 yesterday, negative in the future. */
const daysAgo = (at: number, now: number): number =>
  Math.round((dayStart(new Date(now)) - dayStart(new Date(at))) / 86_400_000);

/**
 * A date as every screen says it: "today 09:24", "yesterday 18:02", then the short date —
 * "26 Nov", with the year when it is not this year's ("26 Nov 2025"). The time is dropped
 * past yesterday; the hover has it.
 */
export const dayText = (at: number, now: number = Date.now()): string => {
  const days = daysAgo(at, now);
  if (days === 0) return `today ${clockText(at)}`;
  if (days === 1) return `yesterday ${clockText(at)}`;
  const then = new Date(at);
  return then.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(then.getFullYear() === new Date(now).getFullYear()
      ? {}
      : { year: "numeric" }),
  });
};

/** "on ", before a {@link dayText} that is a date; nothing before "today" and "yesterday". */
export const onDay = (at: number, now: number = Date.now()): string => {
  const days = daysAgo(at, now);
  return days === 0 || days === 1 ? "" : "on ";
};

/** The full date and time, in the reader's own locale: what a date's hover says. */
export const fullDateText = (at: number): string =>
  new Date(at).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
