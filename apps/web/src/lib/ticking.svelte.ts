/**
 * The time, moving once a second while `when` holds: what a running attempt's duration is
 * read against. Called while a component is set up.
 */
export const ticking = (when: () => boolean): { readonly now: number } => {
  let now = $state(Date.now());
  $effect(() => {
    if (!when()) return;
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });
  return {
    get now() {
      return now;
    },
  };
};
