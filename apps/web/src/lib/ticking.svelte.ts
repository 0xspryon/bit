/**
 * The time, moving once a second while `when` holds — or every `every` ms, for words that say
 * minutes: what a running attempt's duration is read against. Called while a component is set
 * up.
 */
export const ticking = (
  when: () => boolean,
  every = 1000,
): { readonly now: number } => {
  let now = $state(Date.now());
  $effect(() => {
    if (!when()) return;
    const timer = setInterval(() => {
      now = Date.now();
    }, every);
    return () => clearInterval(timer);
  });
  return {
    get now() {
      return now;
    },
  };
};
