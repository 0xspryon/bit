/**
 * A target's findings (A13, A14, findings loop F6a): the list as the server last said, the
 * one finding open on its page — at its current revision or an old one read-only — and the
 * operator's one write, withdrawal with a reason.
 *
 * Server-fed, one target at a time; a late answer for a target the operator has left, or for
 * a finding they have left, is dropped.
 */
import type {
  FindingDetailView,
  FindingProofContentView,
  FindingsView,
} from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";

export type FindingsReadState = "idle" | "loading" | "ready" | "failed";
/** The Finding page's read: `missing` is the server's 404, said on the page. */
export type FindingReadState =
  "idle" | "loading" | "ready" | "missing" | "failed";

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class FindingsState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  view = $state<FindingsView | undefined>(undefined);
  targetId = $state("");
  readState = $state<FindingsReadState>("idle");
  /** Why the list could not be read; "" when it was. */
  detail = $state("");
  /** Withdrawn rows stay in the list, dimmed, unless the operator hides them (A13). */
  showWithdrawn = $state(true);
  query = $state("");

  /** The finding whose page is open, or "" for the list. */
  openId = $state("");
  /** The old revision open read-only; undefined for the current one. */
  openRevision = $state<number | undefined>(undefined);
  page = $state<FindingDetailView | undefined>(undefined);
  pageState = $state<FindingReadState>("idle");
  pageDetail = $state("");
  /** A withdrawal in flight. */
  busy = $state(false);
  /** Why the last withdrawal was refused; "" when it was not. */
  withdrawDetail = $state("");
  /** The proof file open on the page (F6b-2, A14 P1), by name; "" for none. */
  proofOpen = $state("");
  /** Its content once read. */
  proof = $state<FindingProofContentView | undefined>(undefined);
  /** Why it could not be read; "" when it was, or while it is read. */
  proofDetail = $state("");
  /** The cited request under the pointer or the focus: its proof row is lit (A14 P1). */
  citedLit = $state("");

  clear(): void {
    this.view = undefined;
    this.targetId = "";
    this.readState = "idle";
    this.detail = "";
    this.query = "";
    this.showWithdrawn = true;
    this.close();
  }

  /** Back to the list: the page's state goes. */
  close(): void {
    this.openId = "";
    this.openRevision = undefined;
    this.page = undefined;
    this.pageState = "idle";
    this.pageDetail = "";
    this.busy = false;
    this.withdrawDetail = "";
    this.citedLit = "";
    this.closeProof();
  }

  closeProof(): void {
    this.proofOpen = "";
    this.proof = undefined;
    this.proofDetail = "";
  }

  /** A proof row's click: opens the file, or closes it when it is the one open. */
  async toggleProof(name: string): Promise<void> {
    if (this.proofOpen === name) this.closeProof();
    else await this.openProof(name);
  }

  /** Opens one proof file of the open finding; one already open is left as it is. */
  async openProof(name: string): Promise<void> {
    const targetId = this.#host.viewTargetId;
    const findingId = this.openId;
    if (targetId === "" || findingId === "" || this.proofOpen === name) return;
    this.proofOpen = name;
    this.proof = undefined;
    this.proofDetail = "";
    const call = await this.#host.client.findingProof(
      this.#host.serverUrl,
      targetId,
      findingId,
      name,
    );
    if (
      this.#host.viewTargetId !== targetId ||
      this.openId !== findingId ||
      this.proofOpen !== name
    )
      return;
    if (call._tag === "Ok") {
      this.proof = call.value;
      return;
    }
    if (call._tag === "Refused" && this.#expired(call.error)) return;
    this.proofDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This proof could not be read.");
  }

  #expired(error: object & { readonly _tag: string }): boolean {
    if (error._tag !== "Unauthenticated") return false;
    this.#host.signOut("expired");
    return true;
  }

  async load(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    if (this.view === undefined) this.readState = "loading";
    const call = await this.#host.client.findings(
      this.#host.serverUrl,
      targetId,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.view = call.value;
      this.readState = "ready";
      this.detail = "";
      return;
    }
    if (call._tag === "Refused" && this.#expired(call.error)) return;
    this.detail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This target's findings could not be read.");
    if (this.view === undefined) this.readState = "failed";
  }

  /** Opens one finding's page, at its current revision or an old one read-only. */
  async open(findingId: string, revision?: number): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "") return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    const same =
      this.openId === findingId && this.page?.finding.findingId === findingId;
    if (!same) {
      this.page = undefined;
      this.withdrawDetail = "";
    }
    this.openId = findingId;
    this.openRevision = revision;
    if (this.page === undefined) this.pageState = "loading";
    await this.#read(targetId, findingId, revision);
  }

  /** Re-reads the open page as it is now (a live record said the finding moved). */
  async reload(): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.openId === "") return;
    await this.#read(targetId, this.openId, this.openRevision);
  }

  async #read(
    targetId: string,
    findingId: string,
    revision: number | undefined,
  ): Promise<void> {
    const call = await this.#host.client.finding(
      this.#host.serverUrl,
      targetId,
      findingId,
      revision,
    );
    // Left since: the target, the finding, or the revision asked for.
    if (
      this.#host.viewTargetId !== targetId ||
      this.openId !== findingId ||
      this.openRevision !== revision
    )
      return;
    if (call._tag === "Ok") {
      this.page = call.value;
      this.pageState = "ready";
      this.pageDetail = "";
      return;
    }
    if (call._tag === "Refused") {
      if (this.#expired(call.error)) return;
      if (call.error._tag === "FindingNotFound") {
        this.page = undefined;
        this.pageState = "missing";
        this.pageDetail = detailOf(call.error, "No such finding.");
        return;
      }
    }
    this.pageDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This finding could not be read.");
    if (this.page === undefined) this.pageState = "failed";
  }

  /** Withdraws the open finding with the operator's reason; true when it was done. */
  async withdraw(reason: string): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    const findingId = this.openId;
    if (targetId === "" || findingId === "" || this.busy) return false;
    this.busy = true;
    this.withdrawDetail = "";
    try {
      const call = await this.#host.client.withdrawFinding(
        this.#host.serverUrl,
        targetId,
        findingId,
        reason,
      );
      if (this.#host.viewTargetId !== targetId || this.openId !== findingId)
        return false;
      if (call._tag === "Ok") {
        // The current revision: an old one open read-only is left for the finding as it is.
        this.openRevision = undefined;
        this.page = call.value;
        this.pageState = "ready";
        void this.load(targetId);
        return true;
      }
      if (call._tag === "Refused" && this.#expired(call.error)) return false;
      this.withdrawDetail =
        call._tag === "Unreachable"
          ? UNREACHABLE
          : detailOf(call.error, "The finding could not be withdrawn.");
      // A refusal means the page moved (withdrawn in another tab): show it as it is now.
      await this.reload();
      return false;
    } finally {
      this.busy = false;
    }
  }
}
