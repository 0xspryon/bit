/**
 * A target's facts (A11, findings loop F2): the approved set and the facts agents saved that
 * wait for review — as the server last said, and the operator's writes on them.
 *
 * Server-fed, one target at a time; a late answer for a target the operator has left is
 * dropped. Every write answers with the whole page, so nothing here is merged by hand.
 */
import type { FactsView } from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

export type FactsReadState = "idle" | "loading" | "ready" | "failed";

const UNREACHABLE = "No server answered at this address.";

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
  /** A write in flight: the page's buttons wait for it. */
  busy = $state(false);

  /** How many facts wait for review, when this is the open target's answer. */
  get pendingCount(): number | undefined {
    return this.view !== undefined && this.targetId === this.#host.viewTargetId
      ? this.view.pending.length
      : undefined;
  }

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.busy = false;
  }

  /** Takes a call's answer; true when it was the page. */
  #take(
    targetId: string,
    call: Call<FactsView, object & { readonly _tag: string }>,
    fallback: string,
  ): boolean {
    if (this.#host.viewTargetId !== targetId) return false;
    if (call._tag === "Unreachable") {
      this.detail = UNREACHABLE;
      if (this.view === undefined) this.readState = "failed";
      return false;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return false;
      }
      this.detail = detailOf(call.error, fallback);
      if (this.view === undefined) this.readState = "failed";
      return false;
    }
    this.view = call.value;
    this.readState = "ready";
    this.detail = "";
    return true;
  }

  async load(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    if (this.view === undefined) this.readState = "loading";
    const call = await this.#host.client.facts(this.#host.serverUrl, targetId);
    this.#take(targetId, call, "This target's facts could not be read.");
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
      const done = this.#take(
        targetId,
        await run(this.#host.serverUrl, targetId),
        fallback,
      );
      // A refusal means the page moved under the operator (a fact already decided in
      // another tab): show what is there now beside the server's sentence.
      if (!done && this.#host.viewTargetId === targetId) {
        const detail = this.detail;
        const again = await this.#host.client.facts(
          this.#host.serverUrl,
          targetId,
        );
        if (again._tag === "Ok" && this.#host.viewTargetId === targetId) {
          this.view = again.value;
          this.readState = "ready";
          this.detail = detail;
        }
      }
      return done;
    } finally {
      this.busy = false;
    }
  }

  write(body: string): Promise<boolean> {
    return this.#write(
      (url, targetId) => this.#host.client.writeFact(url, targetId, body),
      "The fact could not be saved.",
    );
  }

  approve(factId: string, body?: string): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.approveFact(url, targetId, factId, body),
      "The fact could not be approved.",
    );
  }

  decline(ids: readonly string[], reason: string): Promise<boolean> {
    const [first, ...rest] = ids;
    if (first === undefined) return Promise.resolve(false);
    return this.#write(
      (url, targetId) =>
        this.#host.client.declineFacts(url, targetId, [first, ...rest], reason),
      "The decline could not be recorded.",
    );
  }

  edit(factId: string, body: string): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.editFact(url, targetId, factId, body),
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
