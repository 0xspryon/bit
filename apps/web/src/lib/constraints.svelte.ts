/**
 * A target's constraints (surface tree ST3b-2): what waits for the operator and the
 * approved rules by node, as the server last said, and the operator's writes on them.
 *
 * Server-fed, one target at a time; a late answer for a target the operator has left is
 * dropped. Every write answers with the whole view, so nothing here is merged by hand.
 */
import type { ConstraintKind, ConstraintsView } from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

export type ConstraintsReadState = "idle" | "loading" | "ready" | "failed";

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

/** The node paths a refusal offers in place of one that names no node. */
const nearestOf = (error: object): readonly string[] =>
  "nearest" in error && Array.isArray(error.nearest)
    ? error.nearest.filter((each): each is string => typeof each === "string")
    : [];

export class ConstraintsState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  view = $state<ConstraintsView | undefined>(undefined);
  targetId = $state("");
  readState = $state<ConstraintsReadState>("idle");
  /** Why the last read or write could not be done; "" when it was. */
  detail = $state("");
  /** The node paths the last refusal offered instead; empty when it offered none. */
  nearest = $state<readonly string[]>([]);
  /** A write in flight: the view's buttons wait for it. */
  busy = $state(false);
  /**
   * The rule the address opened (round savepause1); "" for none. The page scrolls to it and
   * marks it, or says it is no longer there. Going to the section by itself drops it.
   */
  openId = $state("");
  /** The section's read is on its way: what is on screen may be from the last visit. */
  reading = $state(false);
  #reads = 0;

  /** How many constraints wait for the operator, when this is the open target's answer. */
  get waitingCount(): number | undefined {
    return this.view !== undefined && this.targetId === this.#host.viewTargetId
      ? this.view.waiting.length
      : undefined;
  }

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.nearest = [];
    this.busy = false;
    this.openId = "";
  }

  /** Takes a call's answer; true when it was the view. */
  #take(
    targetId: string,
    call: Call<ConstraintsView, object & { readonly _tag: string }>,
    fallback: string,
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
    this.detail = "";
    this.nearest = [];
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
      const call = await this.#host.client.constraints(
        this.#host.serverUrl,
        targetId,
      );
      this.#take(
        targetId,
        call,
        "This target's constraints could not be read.",
      );
    } finally {
      this.#reads -= 1;
      this.reading = this.#reads > 0;
    }
  }

  /** One write, then the view as the server answers it; true when it was done. */
  async #write(
    run: (
      url: string,
      targetId: string,
    ) => Promise<Call<ConstraintsView, object & { readonly _tag: string }>>,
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
      // A refusal means the view moved under the operator (a rule already decided in
      // another tab, or by a butler): show what is there now beside the server's sentence.
      if (!done && this.#host.viewTargetId === targetId) {
        const detail = this.detail;
        const nearest = this.nearest;
        const again = await this.#host.client.constraints(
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

  write(draft: {
    readonly nodePath: string | null;
    readonly kind: ConstraintKind;
    readonly rule: string;
    readonly why: string | null;
  }): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.writeConstraint(url, targetId, draft),
      "The constraint could not be saved.",
    );
  }

  approve(
    id: string,
    wording?: { readonly rule: string; readonly why: string | null },
  ): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.approveConstraint(url, targetId, id, wording),
      "The constraint could not be approved.",
    );
  }

  reject(id: string, reason: string): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.rejectConstraint(url, targetId, id, reason),
      "The rejection could not be recorded.",
    );
  }

  edit(
    id: string,
    wording: { readonly rule: string; readonly why: string | null },
  ): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.editConstraint(url, targetId, id, wording),
      "The constraint could not be changed.",
    );
  }

  move(id: string, nodePath: string | null): Promise<boolean> {
    return this.#write(
      (url, targetId) =>
        this.#host.client.moveConstraint(url, targetId, id, nodePath),
      "The constraint could not be moved.",
    );
  }

  retire(id: string): Promise<boolean> {
    return this.#write(
      (url, targetId) => this.#host.client.retireConstraint(url, targetId, id),
      "The constraint could not be retired.",
    );
  }

  delete(id: string): Promise<boolean> {
    return this.#write(
      (url, targetId) => this.#host.client.deleteConstraint(url, targetId, id),
      "The constraint could not be deleted.",
    );
  }
}
