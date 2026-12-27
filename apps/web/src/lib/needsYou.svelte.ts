/**
 * What waits for the operator on the open target (round needsyou, A21), as the server last
 * said, and the operator's decisions on it: the Needs you page's rows, and the number the
 * rail, the browser's tab and the lists of targets show.
 *
 * The number is the rows that still wait, so the page and every number say the same thing at
 * the same moment. It is `undefined` until a list was read: an unread number is no number.
 *
 * **A settled item keeps its place** as one quiet line ({@link NeedsYouRow.settled}) while the
 * page is open, whoever settled it, until the operator acts on another item or leaves.
 */
import type {
  GoalView,
  IntentView,
  LiveQuestion,
  NeedsYouItem,
  NeedsYouView,
} from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

export type NeedsYouReadState = "idle" | "loading" | "ready" | "failed";

const UNREACHABLE = "No server answered at this address.";

/** How an item stopped waiting, as its quiet line says it. */
export interface Settlement {
  /** "Approved", "Settled elsewhere". */
  readonly words: string;
  readonly at: number;
  /** What the server had to add: an unconfirmed delivery, or why a decision came too late. */
  readonly notice?: string;
}

/** One line of the page: an item that waits, or the quiet line of one that no longer does. */
export interface NeedsYouRow {
  readonly item: NeedsYouItem;
  readonly settled?: Settlement;
}

/** What an item that left the list says when nothing told this tab how. */
export const SETTLED_ELSEWHERE = "Settled elsewhere";

/**
 * The page's rows after a read. An item still listed is shown as it is now; one that is gone
 * becomes its quiet line and keeps its place, after the item it stood under; a new one goes
 * where the server puts it. `settledStill` says whether a quiet line stays one although the
 * list still names its item.
 */
export const rowsAfter = (
  before: readonly NeedsYouRow[],
  items: readonly NeedsYouItem[],
  settlementOf: (item: NeedsYouItem) => Settlement,
  settledStill: (row: NeedsYouRow, now: NeedsYouItem) => boolean,
): readonly NeedsYouRow[] => {
  const listed = new Map(items.map((item) => [item.key, item]));
  const quiet = before.flatMap((row): readonly NeedsYouRow[] => {
    const now = listed.get(row.item.key);
    if (now === undefined)
      return [{ ...row, settled: row.settled ?? settlementOf(row.item) }];
    return row.settled !== undefined && settledStill(row, now) ? [row] : [];
  });
  const kept = new Set(quiet.map((row) => row.item.key));
  const rows: NeedsYouRow[] = items
    .filter((item) => !kept.has(item.key))
    .map((item) => ({ item }));
  for (const row of quiet) {
    const above = before
      .slice(
        0,
        before.findIndex((each) => each.item.key === row.item.key),
      )
      .map((each) => each.item.key);
    // Under the nearest item it stood under that is still there; else at the top.
    const at = rows.findLastIndex((each) => above.includes(each.item.key));
    rows.splice(at + 1, 0, row);
  }
  return rows;
};

/** What the state needs from the app around it. */
export interface NeedsYouHost extends AgentFolderHost {
  /** Whether the Needs you page is the screen: only there does a settled item leave a line. */
  readonly needsYouOpen: boolean;
}

export class NeedsYouState {
  readonly #host: NeedsYouHost;

  constructor(host: NeedsYouHost) {
    this.#host = host;
  }

  targetId = $state("");
  readState = $state<NeedsYouReadState>("idle");
  /** Why the last read could not be done; "" when it was. The rows are then the last read's. */
  detail = $state("");
  rows = $state.raw<readonly NeedsYouRow[]>([]);
  #goals = $state.raw<ReadonlyMap<string, GoalView>>(new Map());
  runningWorkers = $state(0);
  /** The items a decision is in flight on, by key. */
  busy = $state.raw<ReadonlySet<string>>(new Set());
  /** Why the last decision on an item was not taken, in the server's words, by key. */
  refusals = $state.raw<Readonly<Record<string, string>>>({});
  /** The item just settled here: focus moves on from it to the next one. */
  settledHere = $state("");
  /** What waits on each target, by id, for the lists of targets; a target not there is unread. */
  #counts = $state.raw<ReadonlyMap<string, number>>(new Map());

  /** The reads sent, and the newest one whose answer was taken: a late older one is dropped. */
  #sent = 0;
  #taken = 0;
  /** At which read each item was settled here: only a later one can list it again. */
  readonly #settledAt = new Map<string, number>();
  /**
   * The read made behind each decision that was not taken: only up to that one can the
   * refusal be why the item is gone. Settled later, it was settled for its own reason.
   */
  readonly #refusedAt = new Map<string, number>();
  /** How a question stopped waiting, as the live feed said it, by the question's id. */
  readonly #said = new Map<string, string>();

  /** How much waits on the open target; `undefined` until it was read. */
  get waiting(): number | undefined {
    return this.readState === "ready" &&
      this.targetId === this.#host.viewTargetId
      ? this.rows.filter((row) => row.settled === undefined).length
      : undefined;
  }

  /** The number a list of targets shows for one of them; `undefined` when it is not known. */
  waitingOn(targetId: string): number | undefined {
    return (
      (targetId === this.#host.viewTargetId ? this.waiting : undefined) ??
      this.#counts.get(targetId)
    );
  }

  goal(goalId: string): GoalView | undefined {
    return this.#goals.get(goalId);
  }

  /** The intent one of the rows is about, for the dialogs the Intents tab opens too. */
  intent(intentId: string): IntentView | undefined {
    for (const { item } of this.rows)
      if ("intent" in item && item.intent.intentId === intentId)
        return item.intent;
    return undefined;
  }

  /** Forgets the target: between two targets the only honest answer is "reading". */
  clear(): void {
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.rows = [];
    this.#goals = new Map();
    this.runningWorkers = 0;
    this.busy = new Set();
    this.refusals = {};
    this.settledHere = "";
    this.#settledAt.clear();
    this.#refusedAt.clear();
    this.#said.clear();
    this.#taken = this.#sent;
  }

  /** Puts the quiet lines away, except the one of `keep`: the operator went on, or left. */
  dropQuiet(keep = ""): void {
    this.rows = this.rows.filter(
      (row) => row.settled === undefined || row.item.key === keep,
    );
  }

  /** The page opens: without the lines of the last visit, and read again. */
  visit(targetId: string): void {
    this.dropQuiet();
    this.refusals = {};
    this.settledHere = "";
    void this.load(targetId);
  }

  async load(targetId: string): Promise<void> {
    if (targetId === "" || this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    if (this.readState !== "ready") this.readState = "loading";
    const read = ++this.#sent;
    const call = await this.#host.client.needsYou(
      this.#host.serverUrl,
      targetId,
    );
    if (this.#host.viewTargetId !== targetId || read <= this.#taken) return;
    this.#taken = read;
    if (call._tag !== "Ok") {
      this.detail = this.#refusal(
        call,
        "What waits for you could not be read.",
      );
      if (this.readState !== "ready") this.readState = "failed";
      return;
    }
    this.#take(call.value, read);
  }

  #take(view: NeedsYouView, read: number): void {
    this.detail = "";
    this.readState = "ready";
    this.runningWorkers = view.runningWorkers;
    const goals = new Map(view.goals.map((goal) => [goal.goalId, goal]));
    if (!this.#host.needsYouOpen) {
      this.#goals = goals;
      this.rows = view.items.map((item) => ({ item }));
      return;
    }
    this.rows = rowsAfter(
      this.rows,
      view.items,
      (item) => {
        const refusal =
          read <= (this.#refusedAt.get(item.key) ?? 0)
            ? this.refusals[item.key]
            : undefined;
        return {
          words:
            item.kind === "round_stopped"
              ? "The goal has a newer round, or is no longer running"
              : item.kind === "goal_paused"
                ? "The goal was resumed, or is over"
                : (this.#said.get(questionIdOf(item)) ?? SETTLED_ELSEWHERE),
          at: Date.now(),
          ...(refusal === undefined ? {} : { notice: refusal }),
        };
      },
      (row, now) =>
        // Asked before the decision was taken, so it cannot know of it.
        (this.#settledAt.get(row.item.key) ?? 0) >= read ||
        // A Re-triage the server has taken and not begun: the claim is as it was.
        (row.item.kind === "triage_pending" && now.since === row.item.since),
    );
    // A quiet line names its goal, which may be under none of the items now.
    this.#goals = new Map([...this.#goals, ...goals]);
  }

  /** What a call that was not taken says, signing the tab out when its session is gone. */
  #refusal(
    call: Exclude<
      Call<unknown, object & { readonly _tag: string }>,
      { readonly _tag: "Ok" }
    >,
    fallback: string,
  ): string {
    if (call._tag === "Unreachable") return UNREACHABLE;
    if (call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return "";
    }
    return "detail" in call.error && typeof call.error.detail === "string"
      ? call.error.detail
      : fallback;
  }

  #refuse(key: string, words: string): void {
    const rest = { ...this.refusals };
    delete rest[key];
    this.refusals = words === "" ? rest : { ...rest, [key]: words };
  }

  /**
   * One decision: the server call, then the item's quiet line with `words`, or the server's
   * reason under an item left as it was. Without `words` the decision settles nothing here
   * (Answer opens a chat). Answers what the server said when it took it.
   */
  async act<A>(
    item: NeedsYouItem,
    words: string | undefined,
    run: (
      url: string,
      targetId: string,
    ) => Promise<Call<A, object & { readonly _tag: string }>>,
  ): Promise<{ readonly value: A } | undefined> {
    const targetId = this.targetId;
    const key = item.key;
    if (targetId === "" || this.busy.has(key)) return undefined;
    this.dropQuiet(key);
    this.busy = new Set([...this.busy, key]);
    this.#refuse(key, "");
    try {
      const call = await run(this.#host.serverUrl, targetId);
      if (this.targetId !== targetId) return undefined;
      if (call._tag !== "Ok") {
        this.#refuse(
          key,
          this.#refusal(call, "The server did not take that decision."),
        );
        // It may have been settled elsewhere meanwhile: show what is there.
        this.#refusedAt.set(key, this.#sent + 1);
        void this.load(targetId);
        return undefined;
      }
      if (words !== undefined) {
        const notice =
          typeof call.value === "object" &&
          call.value !== null &&
          "notice" in call.value &&
          typeof call.value.notice === "string"
            ? call.value.notice
            : undefined;
        this.settle(key, words, notice);
      }
      return { value: call.value };
    } finally {
      this.busy = new Set([...this.busy].filter((each) => each !== key));
    }
  }

  /** An item was settled here: its quiet line, and the list read again behind it. */
  settle(key: string, words: string, notice?: string): void {
    if (!this.rows.some((row) => row.item.key === key)) return;
    this.#settledAt.set(key, this.#sent);
    this.rows = this.rows.map((row) =>
      row.item.key === key
        ? {
            item: row.item,
            settled: {
              words,
              at: Date.now(),
              ...(notice === undefined ? {} : { notice }),
            },
          }
        : row,
    );
    this.settledHere = key;
    void this.load(this.targetId);
  }

  /** A run or a resume was accepted, from a dialog this page opened: its item is settled. */
  ran(intentId: string, words: string): void {
    const row = this.rows.find(
      ({ item }) =>
        (item.kind === "outcome_unknown" || item.kind === "paused_for_you") &&
        item.intent.intentId === intentId,
    );
    if (row === undefined) return;
    this.dropQuiet(row.item.key);
    this.settle(row.item.key, words);
  }

  /** The live feed said a question was asked or stopped waiting: what its line will say. */
  noteQuestion({ questionId, settled, goalId }: LiveQuestion): void {
    if (settled === null) this.#said.delete(questionId);
    else
      this.#said.set(
        questionId,
        settled === "withdrawn"
          ? "Withdrawn"
          : goalId === null
            ? "Settled in the chat"
            : "Settled in the goal chat",
      );
  }

  /** Reads what waits on every target, for a list of them that has just opened. */
  async loadCounts(): Promise<void> {
    const call = await this.#host.client.needsYouCounts(this.#host.serverUrl);
    // Not read: no numbers, rather than old ones.
    this.#counts = new Map(
      call._tag === "Ok"
        ? call.value.targets.map((each) => [each.targetId, each.waiting])
        : [],
    );
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated")
      this.#host.signOut("expired");
  }
}

/** The id the live feed names a question item by; "" for an item that is no agent's question. */
const questionIdOf = (item: NeedsYouItem): string =>
  item.kind === "agent_question"
    ? item.questionId
    : item.kind === "critical_action"
      ? item.action.actionId
      : "";
