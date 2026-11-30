/**
 * Target settings › Briefs (A10 B1–B8, bug-forge E): every one of bit's brief moments and what
 * bit sends for it, one brief read-only, and Delete — as the server last said.
 *
 * The twin of `AgentFolderState`: server-fed, one target at a time, a late answer for a target
 * the operator has left dropped. **A scan is the only read** of the folder, and one scan
 * reads `agents/` and `briefs/` together: Refresh here is Agents' Refresh. While the server
 * says a scan runs, the page asks again each second until it ends (B2).
 */
import type {
  BriefDeletePlan,
  BriefDetailView,
  BriefFolderView,
} from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

export type BriefFolderReadState = "idle" | "loading" | "ready" | "failed";

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class BriefFolderState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  view = $state<BriefFolderView | undefined>(undefined);
  targetId = $state("");
  readState = $state<BriefFolderReadState>("idle");
  /** Why the last read or Refresh could not be done; "" when it was. */
  detail = $state("");
  /** A Refresh in flight. */
  busy = $state(false);
  /** The brief open read-only (B4/B5), and why it could not be read. */
  brief = $state<BriefDetailView | undefined>(undefined);
  briefDetail = $state("");
  /** The delete dialog (B7): its plan, a delete in flight, and why it was refused. */
  plan = $state<BriefDeletePlan | undefined>(undefined);
  planDetail = $state("");
  deleting = $state(false);
  #polling = false;

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.busy = false;
    this.brief = undefined;
    this.briefDetail = "";
    this.plan = undefined;
    this.planDetail = "";
    this.deleting = false;
  }

  /** Asks again each second while the server says a scan runs (B2). */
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
          const call = await this.#host.client.briefFolder(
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

  #take(
    targetId: string,
    call: Call<BriefFolderView, object & { readonly _tag: string }>,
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
    const call = await this.#host.client.briefFolder(
      this.#host.serverUrl,
      targetId,
    );
    this.#take(targetId, call, "This target's briefs could not be read.");
  }

  /** Refresh: the folder — agents and briefs — is read again. */
  async refresh(): Promise<void> {
    const targetId = this.targetId || this.#host.viewTargetId;
    if (targetId === "" || this.busy) return;
    this.busy = true;
    try {
      const call = await this.#host.client.refreshBriefs(
        this.#host.serverUrl,
        targetId,
      );
      this.#take(targetId, call, "The folder could not be read again.");
      if (this.brief !== undefined)
        await this.loadDetail(targetId, this.brief.brief.moment);
    } finally {
      this.busy = false;
    }
  }

  /** One brief, read-only (B4): read from the server each time it opens. */
  async loadDetail(targetId: string, moment: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.brief?.brief.moment !== moment) this.brief = undefined;
    this.briefDetail = "";
    const call = await this.#host.client.briefDetail(
      this.#host.serverUrl,
      targetId,
      moment,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.brief = call.value;
      return;
    }
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    this.brief = undefined;
    this.briefDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, `bit could not read the brief ${moment}.`);
  }

  /** Opens the delete dialog (B7). */
  async askDelete(moment: string): Promise<void> {
    const targetId = this.targetId || this.#host.viewTargetId;
    this.plan = undefined;
    this.planDetail = "";
    const call = await this.#host.client.briefDeletePlan(
      this.#host.serverUrl,
      targetId,
      moment,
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
        : detailOf(
            call.error,
            `bit could not say what deleting ${moment} does.`,
          );
  }

  closeDelete(): void {
    this.plan = undefined;
    this.planDetail = "";
  }

  /** Deletes the stored copy the dialog shows. True when it was deleted. */
  async confirmDelete(): Promise<boolean> {
    const plan = this.plan;
    const targetId = this.targetId || this.#host.viewTargetId;
    if (plan === undefined || this.deleting) return false;
    this.deleting = true;
    try {
      const call = await this.#host.client.deleteBrief(
        this.#host.serverUrl,
        targetId,
        plan.moment,
      );
      if (this.#host.viewTargetId !== targetId) return false;
      if (call._tag === "Ok") {
        this.view = call.value;
        this.plan = undefined;
        if (this.brief?.brief.moment === plan.moment)
          await this.loadDetail(targetId, plan.moment);
        return true;
      }
      if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return false;
      }
      this.planDetail =
        call._tag === "Unreachable"
          ? UNREACHABLE
          : detailOf(call.error, `${plan.moment} was not deleted.`);
      return false;
    } finally {
      this.deleting = false;
    }
  }
}
