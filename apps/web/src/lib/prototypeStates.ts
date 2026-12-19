/**
 * The prototype's state picker (`ScenarioBar`): mock screens to compare states without
 * reproducing them. It is a development tool and is shown in `bun run dev` only (lan review
 * L6): the page renders it under SvelteKit's `dev` flag, which a production build sets to
 * `false`, so the release's bundle does not carry it — and anyone on the network who opens
 * an exposed bit sees no mock targets.
 *
 * This label is the picker's accessible name, and the release script (`scripts/release.ts`)
 * refuses a web build in which it appears: one string, so the check cannot drift from the
 * component it looks for.
 */
export const PROTOTYPE_STATES_LABEL = "Prototype states";
