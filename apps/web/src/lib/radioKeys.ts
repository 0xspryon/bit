/**
 * The keys of a group of radio buttons that act at once (round contexts4): the arrows, Home
 * and End move the focus and nothing else; Space or Enter picks, as a press does.
 *
 * Not the browser's own radios, whose arrows pick as they pass: from Full access down to
 * Excluded they would set Report only on the way, and running workers are told of each.
 */
const STEPS: Readonly<Record<string, 1 | -1>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

export const moveInRadios = (
  event: KeyboardEvent & { readonly currentTarget: HTMLElement },
): void => {
  const radios = [
    ...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'),
  ];
  const at = radios.findIndex((each) => each === event.target);
  if (at === -1) return;
  const step = STEPS[event.key];
  const next =
    step !== undefined
      ? radios[(at + step + radios.length) % radios.length]
      : event.key === "Home"
        ? radios[0]
        : event.key === "End"
          ? radios.at(-1)
          : undefined;
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
};
