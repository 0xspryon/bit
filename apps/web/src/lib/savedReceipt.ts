/**
 * What the goal chat's "Saved as a constraint" card asks the page above it (A26 S4): the
 * record's place, and a way there. A chat with no goal page above sets nothing, and the card
 * shows what was saved without a link.
 */
import { getContext, setContext } from "svelte";

import type { SavedRecord } from "./chat";
import type { Place } from "./place";

export interface SavedContext {
  readonly place: (saved: SavedRecord) => Place;
  readonly open: (place: Place) => void;
}

const SAVED_CONTEXT = Symbol("saved-receipt-context");

/** Gives the chat's saved cards their link. Call during init. */
export const setSavedContext = (context: SavedContext): void => {
  setContext(SAVED_CONTEXT, context);
};

/** The context a chat above set, or `undefined`. */
export const savedContext = (): SavedContext | undefined =>
  getContext<SavedContext | undefined>(SAVED_CONTEXT);
