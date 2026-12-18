/**
 * How a model picker asks the server for the harnesses' current answer when it opens (fuq,
 * R1-L1), without knowing the app it is drawn in.
 *
 * A harness's model list moves while the server runs — Claude Code fetches more of it once a
 * folder's first session has run, a provider adds a model — and the server asks the harness
 * whenever it is asked (fup, item 1). A picker that showed what the app read at sign-in would
 * show an answer from earlier in the session. The screen that holds the app sets this in
 * context ({@link setHarnessAsk}); `ModelSelector` asks when its dialog opens and shows that
 * it is asking. Absent (the state picker, a component test): nothing is asked, and the
 * picker shows what it was given.
 */
import { getContext, setContext } from "svelte";

export interface HarnessAsk {
  /**
   * Asks `instance` now (absent: every instance); answers when the list is in. Never
   * rejects.
   */
  readonly ask: (instance?: string) => Promise<void>;
  /** Whether an ask that covers `instance` is with the server. */
  readonly asking: (instance?: string) => boolean;
}

const KEY = Symbol("bit.harnessAsk");

/** Called by the screen that holds the app, during its initialisation. */
export const setHarnessAsk = (ask: HarnessAsk): void => {
  setContext(KEY, ask);
};

/** The same ask as a context map, for a component mounted on its own (the DOM tests). */
export const harnessAskContext = (ask: HarnessAsk): Map<symbol, HarnessAsk> =>
  new Map([[KEY, ask]]);

/** The ask the enclosing screen set, or `undefined`. */
export const harnessAsk = (): HarnessAsk | undefined =>
  getContext<HarnessAsk | undefined>(KEY);
