/**
 * Target settings › Agents (goal port slice F; A10 T2–T8, bug-forge D): the folder a target
 * reads its agent definition files from, the records the server holds from it, one
 * definition read-only, and Delete — as the server last said.
 *
 * Server-fed, one target at a time like `GoalSettingsState`: a late answer for a target the
 * operator has left is dropped. **A scan is the only read** of the folder — 10 s after the
 * server starts, Refresh, or a new path; opening the page reads what the server holds. While
 * the server says a scan is running, the page asks again each second until it ends, and the
 * list stays as it was meanwhile (T3). A folder the server cannot read keeps the last list;
 * the server's `error` says why, beside the field.
 */
import type {
  AgentDeletePlan,
  AgentDetailView,
  AgentFolderView,
} from "@bit/contracts";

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
  /** The definition open read-only (T5), and why it could not be read. */
  agent = $state<AgentDetailView | undefined>(undefined);
  agentDetail = $state("");
  /** The delete dialog (T7b): its plan, a delete in flight, and why it was refused. */
  plan = $state<AgentDeletePlan | undefined>(undefined);
  planDetail = $state("");
  deleting = $state(false);
  #polling = false;

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.busy = false;
    this.agent = undefined;
    this.agentDetail = "";
    this.plan = undefined;
    this.planDetail = "";
    this.deleting = false;
  }

  /** Asks again each second while the server says a scan runs (10 s after launch). */
  #followScan(targetId: string): void {
    if (this.#polling || this.view?.scanning !== true) return;
    this.#polling = true;
    const tick = () => {
      setTimeout(() => {
        void (async () => {
          if (
            this.#host.viewTargetId !== targetId ||
            this.targetId !== targetId
          ) {
            this.#polling = false;
            return;
          }
          const call = await this.#host.client.agentFolder(
            this.#host.serverUrl,
            targetId,
          );
          if (call._tag === "Ok" && this.#host.viewTargetId === targetId)
            this.view = call.value;
          if (this.view?.scanning === true) tick();
          else this.#polling = false;
        })();
      }, 1000);
    };
    tick();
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
    this.#followScan(targetId);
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

  /** One definition, read-only (T5): read from the server each time it opens. */
  async loadDetail(targetId: string, name: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.agent?.agent.name !== name) this.agent = undefined;
    this.agentDetail = "";
    const call = await this.#host.client.agentDetail(
      this.#host.serverUrl,
      targetId,
      name,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.agent = call.value;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    this.agent = undefined;
    this.agentDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, `bit could not read the definition ${name}.`);
  }

  /** Opens the delete dialog (T7b): what deleting `name` would do, or why it is refused. */
  async askDelete(name: string): Promise<void> {
    const targetId = this.targetId || this.#host.viewTargetId;
    this.plan = undefined;
    this.planDetail = "";
    const call = await this.#host.client.agentDeletePlan(
      this.#host.serverUrl,
      targetId,
      name,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.plan = call.value;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    this.planDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, `bit could not say what deleting ${name} does.`);
  }

  closeDelete(): void {
    this.plan = undefined;
    this.planDetail = "";
  }

  /** Deletes the agent the dialog shows. True when it was deleted. */
  async confirmDelete(): Promise<boolean> {
    const plan = this.plan;
    const targetId = this.targetId || this.#host.viewTargetId;
    if (plan === undefined || this.deleting) return false;
    this.deleting = true;
    try {
      const call = await this.#host.client.deleteAgent(
        this.#host.serverUrl,
        targetId,
        plan.name,
      );
      if (this.#host.viewTargetId !== targetId) return false;
      if (call._tag === "Ok") {
        this.view = call.value;
        this.plan = undefined;
        if (this.agent?.agent.name === plan.name) this.agent = undefined;
        return true;
      }
      if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return false;
      }
      this.planDetail =
        call._tag === "Unreachable"
          ? UNREACHABLE
          : detailOf(call.error, `${plan.name} was not deleted.`);
      return false;
    } finally {
      this.deleting = false;
    }
  }
}
