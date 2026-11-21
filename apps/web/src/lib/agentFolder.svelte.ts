/**
 * Target settings › Agents (goal port slice F): the folder a target reads its agent
 * definition files from, and the set the server last loaded from it, as the server last said.
 *
 * Server-fed, one target at a time like `GoalSettingsState`: a late answer for a target the
 * operator has left is dropped. **Refresh is the only read** of the folder — opening the page
 * reads what the server holds, never the folder — and changing the path loads the new one
 * the same way. A folder the server cannot read keeps the last loaded set; the server's
 * `error` says why, beside the field.
 */
import type { AgentFolderView } from "@bit/contracts";

import type { Call, ServerClient } from "./client";

export type AgentFolderReadState = "idle" | "loading" | "ready" | "failed";

/** What the state needs from the app around it. */
export interface AgentFolderHost {
  readonly client: ServerClient;
  readonly serverUrl: string;
  readonly viewTargetId: string;
  signOut(reason: "expired"): void;
}

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class AgentFolderState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  view = $state<AgentFolderView | undefined>(undefined);
  targetId = $state("");
  readState = $state<AgentFolderReadState>("idle");
  /** Why the last read, Refresh or path change could not be done; "" when it was. */
  detail = $state("");
  /** A Refresh or a path change in flight. */
  busy = $state(false);

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.busy = false;
  }

  /** Takes one answer for `targetId`, or says why there was none. */
  #take(
    targetId: string,
    call: Call<AgentFolderView, object & { readonly _tag: string }>,
    fallback: string,
  ): void {
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Unreachable") {
      this.detail = UNREACHABLE;
      if (this.view === undefined) this.readState = "failed";
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return;
      }
      this.detail = detailOf(call.error, fallback);
      if (this.view === undefined) this.readState = "failed";
      return;
    }
    this.view = call.value;
    this.readState = "ready";
    this.detail = "";
  }

  /** What the server holds for the target: no folder is read. */
  async load(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    this.readState = this.view === undefined ? "loading" : this.readState;
    const call = await this.#host.client.agentFolder(
      this.#host.serverUrl,
      targetId,
    );
    this.#take(
      targetId,
      call,
      "This target's agent definitions could not be read.",
    );
  }

  /** Refresh: the folder is read again. */
  async refresh(): Promise<void> {
    const targetId = this.targetId;
    if (targetId === "" || this.busy) return;
    this.busy = true;
    try {
      const call = await this.#host.client.refreshAgents(
        this.#host.serverUrl,
        targetId,
      );
      this.#take(targetId, call, "The folder could not be read again.");
    } finally {
      this.busy = false;
    }
  }

  /** Points the target at `folder` and loads it. */
  async setFolder(folder: string): Promise<void> {
    const targetId = this.targetId;
    if (targetId === "" || this.busy) return;
    this.busy = true;
    try {
      const call = await this.#host.client.setAgentFolder(
        this.#host.serverUrl,
        targetId,
        folder,
      );
      this.#take(targetId, call, "The folder was not changed.");
    } finally {
      this.busy = false;
    }
  }
}
