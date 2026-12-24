/**
 * The Observations page (A17, round obev): one page of the target's observations across
 * every goal, newest first, with the filters the server runs, and the one record open in
 * the panel, or on its own page (A19, round obspage).
 *
 * The filters, the page and the open record are the page's place: `placeOf` reads them
 * here, so a filter change writes the URL and a link restores them. Server-fed, one target
 * at a time; an answer for a target, a filter set or a record the operator has since left is
 * dropped. A live record re-reads the page and the open record without a "loading" state in
 * between, so a new observation or a triage change lands where the operator is reading.
 */
import {
  DEFAULT_OBSERVATION_PAGE_SIZE,
  OBSERVATION_PAGE_SIZES,
  type ObservationOutcomeFilter,
  type TargetObservationDetail,
  type TargetObservationsView,
} from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";

export type ObservationsReadState = "idle" | "loading" | "ready" | "failed";
/** The panel's read: `missing` is the server's 404, said in the panel. */
export type ObservationReadState =
  "idle" | "loading" | "ready" | "missing" | "failed";

/** What a link or the filter row asks the page to show. Absent means the default. */
export interface ObservationsAsk {
  readonly q?: string | undefined;
  readonly outcome?: ObservationOutcomeFilter | undefined;
  readonly goal?: string | undefined;
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  /** The observation open in the panel. */
  readonly open?: string | undefined;
}

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

/** A page size the server pages by, or the default. */
export const observationPageSize = (size: number | undefined): number =>
  OBSERVATION_PAGE_SIZES.find((each) => each === size) ??
  DEFAULT_OBSERVATION_PAGE_SIZE;

export class ObservationsState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  targetId = $state("");
  view = $state<TargetObservationsView | undefined>(undefined);
  readState = $state<ObservationsReadState>("idle");
  /** Why the list could not be read; "" when it was. */
  detail = $state("");

  /** The search over claim and result line, as typed. */
  q = $state("");
  /** One outcome, Triage pending, or "" for all. */
  outcome = $state<ObservationOutcomeFilter | "">("");
  /** One goal's id, or "" for every goal. */
  goal = $state("");
  page = $state(1);
  pageSize = $state<number>(DEFAULT_OBSERVATION_PAGE_SIZE);

  /** The observation open in the panel, or on its own page; "" for neither. */
  openId = $state("");
  /** The open observation is on its own page (A19) rather than in the panel over the list. */
  ownPage = $state(false);
  /** The row whose page was just left: the list comes back with it in view. */
  leftRow = "";
  record = $state<TargetObservationDetail | undefined>(undefined);
  recordState = $state<ObservationReadState>("idle");
  recordDetail = $state("");

  /** The newest list read: an older answer that lands after it is dropped. */
  #read = 0;
  #recordRead = 0;

  clear(): void {
    this.targetId = "";
    this.view = undefined;
    this.readState = "idle";
    this.detail = "";
    this.q = "";
    this.outcome = "";
    this.goal = "";
    this.page = 1;
    this.pageSize = DEFAULT_OBSERVATION_PAGE_SIZE;
    this.close();
  }

  /** Puts the panel away, or the observation's own page. The list keeps its page. */
  close(): void {
    this.openId = "";
    this.ownPage = false;
    this.record = undefined;
    this.recordState = "idle";
    this.recordDetail = "";
  }

  /** Whether any filter narrows the list. */
  get filtered(): boolean {
    return this.q.trim() !== "" || this.outcome !== "" || this.goal !== "";
  }

  /**
   * Arrives on the page as a link or the rail asks: the filters it names and nothing else.
   * The same filters on a list already read is a visit, which re-reads it quietly.
   */
  arrive(targetId: string, ask: ObservationsAsk): void {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    const next = {
      q: ask.q ?? "",
      outcome: ask.outcome ?? "",
      goal: ask.goal ?? "",
      page: ask.page ?? 1,
      pageSize: observationPageSize(ask.pageSize),
    } as const;
    const same =
      this.view !== undefined &&
      next.q === this.q &&
      next.outcome === this.outcome &&
      next.goal === this.goal &&
      next.page === this.page &&
      next.pageSize === this.pageSize;
    this.q = next.q;
    this.outcome = next.outcome;
    this.goal = next.goal;
    this.page = next.page;
    this.pageSize = next.pageSize;
    this.#leaveOwnPage();
    void this.load(same);
    const open = ask.open ?? "";
    if (open === "") this.close();
    else if (open !== this.openId || this.record === undefined)
      void this.open(open);
  }

  /** A visit from the rail: the list as it was left, re-read. */
  visit(targetId: string): void {
    if (this.targetId !== targetId || this.view === undefined) {
      this.arrive(targetId, {});
      return;
    }
    // Going to the section is going to its list: an observation's own page is left.
    if (this.ownPage) this.close();
    void this.refresh();
  }

  /**
   * A filter or the page size changed: back to page 1, which is the filtered set's first.
   * The panel stays open on its record; the list behind it moves.
   */
  setFilters(change: {
    readonly q?: string;
    readonly outcome?: ObservationOutcomeFilter | "";
    readonly goal?: string;
    readonly pageSize?: number;
  }): void {
    if (change.q !== undefined) this.q = change.q;
    if (change.outcome !== undefined) this.outcome = change.outcome;
    if (change.goal !== undefined) this.goal = change.goal;
    if (change.pageSize !== undefined)
      this.pageSize = observationPageSize(change.pageSize);
    this.page = 1;
    void this.load(false);
  }

  /** Every filter back to its default (Clear filters, or Esc on the no-match state). */
  clearFilters(): void {
    this.setFilters({ q: "", outcome: "", goal: "" });
  }

  setPage(page: number): void {
    if (page === this.page) return;
    this.page = Math.max(1, page);
    void this.load(false);
  }

  /**
   * Re-reads what is on screen as it is now, without a loading state: the open record, and
   * the list unless the record has its own page (the list is read again on the way back).
   */
  async refresh(): Promise<void> {
    await Promise.all([
      this.ownPage ? Promise.resolve() : this.load(true),
      this.openId === "" ? Promise.resolve() : this.#readRecord(this.openId),
    ]);
  }

  /**
   * Reads the page the filters name. `quiet` keeps the rows on screen while it reads (a
   * visit, a live record); otherwise a filtered set that is not yet read says so.
   */
  async load(quiet: boolean): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.targetId !== targetId) return;
    const read = ++this.#read;
    if (!quiet || this.view === undefined) this.readState = "loading";
    const call = await this.#host.client.observations(
      this.#host.serverUrl,
      targetId,
      {
        q: this.q,
        outcome: this.outcome === "" ? undefined : this.outcome,
        goal: this.goal === "" ? undefined : this.goal,
        page: this.page,
        pageSize: this.pageSize,
      },
    );
    if (this.#host.viewTargetId !== targetId || read !== this.#read) return;
    if (call._tag === "Ok") {
      this.view = call.value;
      // A page past the end is the last page: the server says which it read.
      this.page = call.value.page;
      this.readState = "ready";
      this.detail = "";
      return;
    }
    if (call._tag === "Refused" && this.#expired(call.error)) return;
    this.detail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This target's observations could not be read.");
    this.readState = "failed";
  }

  /** Opens one observation in the panel; the list keeps its page. */
  async open(observationId: string): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "") return;
    if (this.openId !== observationId) this.record = undefined;
    this.openId = observationId;
    this.recordDetail = "";
    if (this.record === undefined) this.recordState = "loading";
    await this.#readRecord(observationId);
  }

  /** Opens one observation on its own page (A19). The panel's record is shown at once. */
  openPage(observationId: string): void {
    this.ownPage = true;
    void this.open(observationId);
  }

  /** From an observation's own page back to the list, with its filters and page as left. */
  closePage(): void {
    this.#leaveOwnPage();
    this.close();
    void this.load(true);
  }

  #leaveOwnPage(): void {
    if (!this.ownPage) return;
    this.ownPage = false;
    this.leftRow = this.openId;
  }

  async #readRecord(observationId: string): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "") return;
    const read = ++this.#recordRead;
    const call = await this.#host.client.observation(
      this.#host.serverUrl,
      targetId,
      observationId,
    );
    if (
      this.#host.viewTargetId !== targetId ||
      this.openId !== observationId ||
      read !== this.#recordRead
    )
      return;
    if (call._tag === "Ok") {
      this.record = call.value;
      this.recordState = "ready";
      this.recordDetail = "";
      return;
    }
    if (call._tag === "Refused" && this.#expired(call.error)) return;
    if (call._tag === "Refused" && call.error._tag === "ObservationNotFound") {
      this.record = undefined;
      this.recordState = "missing";
      this.recordDetail = detailOf(
        call.error,
        "This target holds no such observation.",
      );
      return;
    }
    this.recordDetail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This observation could not be read.");
    if (this.record === undefined) this.recordState = "failed";
  }

  #expired(error: object & { readonly _tag: string }): boolean {
    if (error._tag !== "Unauthenticated") return false;
    this.#host.signOut("expired");
    return true;
  }
}
