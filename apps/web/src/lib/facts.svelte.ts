/**
 * A target's facts (A11, findings loop F2): the approved set as the server last said, by
 * node (surface tree ST4), and the operator's writes on it. What the goal agent saves on
 * their word (round savepause1) arrives as any change of the set does.
 *
 * Server-fed, one target at a time; a late answer for a target the operator has left is
 * dropped. Every write answers with the whole page, so nothing here is merged by hand.
 */
import type { FactsView } from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

export type FactsReadState = "idle" | "loading" | "ready" | "failed";

const UNREACHABLE = "No server answered at this address.";

const nearestOf = (error: object): readonly string[] =>
  "nearest" in error && Array.isArray(error.nearest)
    ? error.nearest.filter((each): each is string => typeof each === "string")
    : [];

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class FactsState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  view = $state<FactsView | undefined>(undefined);
  targetId = $state("");
  readState = $state<FactsReadState>("idle");
  /** Why the last read or write could not be done; "" when it was. */
  detail = $state("");
  /** The nearest node paths a refused node path came with (ST4); empty otherwise. */
  nearest = $state<readonly string[]>([]);
  /** A write in flight: the page's buttons wait for it. */
  busy = $state(false);
  /**
   * The fact the address opened (round savepause1); "" for none. The page scrolls to it and
   * marks it, or says it is no longer there. Going to the section by itself drops it.
   */
  openId = $state("");
  /** The section's read is on its way: what is on screen may be from the last visit. */
  reading = $state(false);
  #reads = 0;
  /**
   * The shown refusal is a write's (ST4b, ST4 review 2 RV2-L4b): a background re-read keeps
   * it. A refused Keep is refused because a newer mark arrived, and that mark's own record
   * sets off the page's live re-read — which, landing a moment later, used to clear the
   * sentence and leave the operator a Keep that seemed to do nothing. Cleared by
   * {@link forget}, by a write that is done, and by leaving the target.
   */
  #writeRefused = false;

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.nearest = [];
    this.busy = false;
    this.openId = "";
    this.#writeRefused = false;
  }

  /** Drops the last refusal: the operator moved on. */
  forget(): void {
    this.detail = "";
    this.nearest = [];
    this.#writeRefused = false;
  }

  /** Takes a call's answer; true when it was the page. */
  #take(
    targetId: string,
    call: Call<FactsView, object & { readonly _tag: string }>,
    fallback: string,
    background = false,
  ): boolean {
    if (this.#host.viewTargetId !== targetId) return false;
    if (call._tag === "Unreachable") {
      this.detail = UNREACHABLE;
      this.nearest = [];
      if (this.view === undefined) this.readState = "failed";
      return false;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return false;
      }
      this.detail = detailOf(call.error, fallback);
      this.nearest = nearestOf(call.error);
      if (this.view === undefined) this.readState = "failed";
      return false;
    }
    this.view = call.value;
    this.readState = "ready";
    // A background re-read keeps a write's refusal: it is what the operator just did.
    if (!(background && this.#writeRefused)) {
      this.detail = "";
      this.nearest = [];
    }
    return true;
  }

  async load(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    if (this.view === undefined) this.readState = "loading";
    this.#reads += 1;
    this.reading = true;
    try {
      const call = await this.#host.client.facts(
        this.#host.serverUrl,
        targetId,
      );
      this.#take(
        targetId,
        call,
        "This target's facts could not be read.",
        true,
      );
    } finally {
      this.#reads -= 1;
      this.reading = this.#reads > 0;
    }
  }

  /** One write, then the page as the server answers it; true when it was done. */
  async #write(
    run: (
      url: string,
      targetId: string,
    ) => Promise<Call<FactsView, object & { readonly _tag: string }>>,
    fallback: string,
  ): Promise<boolean> {
    const targetId = this.targetId || this.#host.viewTargetId;
    if (targetId === "" || this.busy) return false;
    this.busy = true;
    try {
      const call = await run(this.#host.serverUrl, targetId);
      const done = this.#take(targetId, call, fallback);
      // The server's refusal, not a lost connection: a read that answers has news for that.
      this.#writeRefused =
        call._tag === "Refused" && this.#host.viewTargetId === targetId;
      // A refusal means the page moved under the operator (a fact already decided in
      // another tab): show what is there now beside the server's sentence.
      if (!done && this.#host.viewTargetId === targetId) {
        const detail = this.detail;
        const nearest = this.nearest;
        const again = await this.#host.client.facts(
          this.#host.serverUrl,
          targetId,
        );
        if (again._tag === "Ok" && this.#host.viewTargetId === targetId) {
          this.view = again.value;
          this.readState = "ready";
          this.detail = detail;
          this.nearest = nearest;
        }
      }
      return done;
    } finally {
      this.busy = false;
    }
  }

  write(body: string, nodePath: string | null = null): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.writeFact(url, targetId, body, nodePath),
      "The fact could not be saved.",
    );
  }

  move(factId: string, nodePath: string | null): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.moveFact(url, targetId, factId, nodePath),
      "The fact could not be moved.",
    );
  }

  /** *Keep as is*, answering the mark the page shows (ST4 fix 1, RV-L1). */
  keep(factId: string, answersMark: string): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.keepFact(url, targetId, factId, answersMark),
      "The fact could not be kept as is.",
    );
  }

  /** An edit, answering the mark the page showed when it began, or none. */
  edit(
    factId: string,
    body: string,
    answersMark: string | null,
  ): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.editFact(url, targetId, factId, body, answersMark),
      "The fact could not be saved.",
    );
  }

  retire(factId: string): Promise<boolean> {
    return this.#write(
      (url, targetId) => this.#host.client.retireFact(url, targetId, factId),
      "The fact could not be retired.",
    );
  }
}
