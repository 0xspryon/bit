/**
 * The ids an agent writes in its text (`int_…`, `att_…`, `obs_…`, `con_…`), as the short names
 * bit uses for them, with where each one is: an intent's question, "Attempt 1",
 * "observation 2", "constraint". An id bit cannot match with what it has read stays as the
 * agent wrote it.
 */
import type { IntentView } from "@bit/contracts";

import type { App } from "./app.svelte";
import type { ConstraintsState } from "./constraints.svelte";
import { observationNumber } from "./intentText";
import { constraintPlace, type Place } from "./place";

/** What an id is looked up in. */
export type RefSource = Pick<
  App,
  "intents" | "intentsGoalId" | "viewTargetId"
> & { readonly constraints: Pick<ConstraintsState, "view" | "targetId"> };

/** A piece of the text: plain, or the name of one thing with its place. */
export interface RefPart {
  readonly text: string;
  readonly place?: Place;
  readonly title?: string;
}

/** An id, with the word for it when the agent wrote that in front: they become one name. */
const REF =
  /(?:\b(attempt|observation|constraint)\s+)?\b((?:int|att|obs|con)_\w*[a-z\d])/giu;

/** Whether a text names an intent, an attempt or an observation: those need the goal's intents. */
export const namesIntents = (text: string): boolean =>
  /\b(?:int|att|obs)_\w/u.test(text);

/** How much of an intent's question stands for it inside a sentence. */
const QUESTION_MAX = 60;

const quoted = (question: string): string => {
  const one = question.replace(/\s+/gu, " ").trim();
  return `“${one.length <= QUESTION_MAX ? one : `${one.slice(0, QUESTION_MAX - 1).trimEnd()}…`}”`;
};

/**
 * Where a constraint is shown, and its rule when that was read; `undefined` once the target's
 * constraints were read and it is not among them (deleted since).
 */
export const constraintRef = (
  app: RefSource,
  constraintId: string,
): { readonly place: Place; readonly rule?: string } | undefined => {
  const place = constraintPlace(app.viewTargetId, constraintId);
  const { view, targetId } = app.constraints;
  if (view === undefined || targetId !== app.viewTargetId) return { place };
  const found = [
    ...view.waiting,
    ...view.approved.flatMap((group) => group.constraints),
  ].find((each) => each.id === constraintId);
  return found === undefined ? undefined : { place, rule: found.rule };
};

/** One id's name and place; `undefined` for one bit cannot match. */
const refOf = (
  app: RefSource,
  id: string,
  goalId: string,
  intents: readonly IntentView[],
): RefPart | undefined => {
  const targetId = app.viewTargetId;
  if (id.startsWith("con_")) {
    const found = constraintRef(app, id);
    return found === undefined
      ? undefined
      : {
          text: "constraint",
          place: found.place,
          ...(found.rule === undefined ? {} : { title: found.rule }),
        };
  }
  if (id.startsWith("int_")) {
    const intent = intents.find((each) => each.intentId === id);
    return intent === undefined
      ? undefined
      : {
          text: quoted(intent.question),
          title: intent.question,
          place: { kind: "intent", targetId, goalId, intentId: id },
        };
  }
  const attemptId = id.replace(/^obs_\d+_(?=att_)/u, "");
  for (const intent of intents) {
    const attempt = intent.attemptList.find(
      (each) => each.attemptId === attemptId,
    );
    if (attempt === undefined) continue;
    // Attempts are counted per intent: the question says of which one.
    const title = `Attempt ${String(attempt.number)} of “${intent.question}”`;
    return id === attemptId
      ? {
          text: `Attempt ${String(attempt.number)}`,
          title,
          place: {
            kind: "attempt",
            targetId,
            attemptId,
            goalId,
            intentId: intent.intentId,
          },
        }
      : {
          text: `observation ${String(observationNumber(id))}`,
          title: `Recorded in ${title.replace("A", "a")}`,
          place: { kind: "observation", targetId, observationId: id },
        };
  }
  return undefined;
};

/**
 * A text in pieces. `intents` are the goal's; without them, those the app has open, when
 * they are this goal's.
 */
export const textRefs = (
  app: RefSource,
  text: string,
  goalId: string,
  intents: readonly IntentView[] = app.intentsGoalId === goalId
    ? app.intents
    : [],
): readonly RefPart[] => {
  const parts: RefPart[] = [];
  let from = 0;
  for (const match of text.matchAll(REF)) {
    const id = match[2] ?? "";
    const ref = refOf(app, id, goalId, intents);
    if (ref === undefined) continue;
    const word = match[1] ?? "";
    // Only the word for this very kind of thing is part of its name.
    const own = word.toLowerCase() === ref.text.split(" ")[0]?.toLowerCase();
    const at = own ? match.index : match.index + match[0].length - id.length;
    if (at > from) parts.push({ text: text.slice(from, at) });
    parts.push(
      own && /^[A-Z]/u.test(word)
        ? { ...ref, text: ref.text[0]?.toUpperCase() + ref.text.slice(1) }
        : ref,
    );
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
};

/** The same names without links, for a title or one cut line. */
export const plainRefs = (
  app: RefSource,
  text: string,
  goalId: string,
): string =>
  textRefs(app, text, goalId)
    .map((part) => part.text)
    .join("");
