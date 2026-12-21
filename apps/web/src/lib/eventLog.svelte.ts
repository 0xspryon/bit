/**
 * The Event log page (A18, round obev): one page of the target's events, newest first, with
 * the search and kind groups the server runs, the one row expanded in place, and the new
 * events that arrived while the page was open.
 *
 * **The page does not shift under the reader** (E4). A live record does not re-read the
 * rows on screen: it reads page 1 as it is now, behind them, and the pill says how many
 * events are new — the difference in the filtered total. Clicking the pill shows that read,
 * on page 1, with the new rows marked by a dot that fades. A later page never moves; the pill
 * there goes to page 1.
 */
import {
  DEFAULT_EVENT_PAGE_SIZE,
  EVENT_GROUPS,
  EVENT_PAGE_SIZES,
  type EventGroup,
  type EventsView,
} from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";

export type EventsReadState = "idle" | "loading" | "ready" | "failed";

/** What a link or the filter row asks the page to show. Absent means the default. */
export interface EventsAsk {
  readonly q?: string | undefined;
  readonly groups?: readonly EventGroup[] | undefined;
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
}

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

/** A page size the server pages by, or the default. */
export const eventPageSize = (size: number | undefined): number =>
  EVENT_PAGE_SIZES.find((each) => each === size) ?? DEFAULT_EVENT_PAGE_SIZE;

/** The groups in menu order, each once. */
const inOrder = (groups: readonly EventGroup[]): readonly EventGroup[] =>
  EVENT_GROUPS.filter((group) => groups.includes(group));

export class EventLogState {
  readonly #host: AgentFolderHost;

  constructor(host: AgentFolderHost) {
    this.#host = host;
  }

  targetId = $state("");
  view = $state<EventsView | undefined>(undefined);
  readState = $state<EventsReadState>("idle");
  detail = $state("");

  q = $state("");
  /** The kind groups checked; none (or every one) is all kinds. */
  groups = $state<readonly EventGroup[]>([]);
  page = $state(1);
  pageSize = $state<number>(DEFAULT_EVENT_PAGE_SIZE);

  /** The one row open in place, by event id, or "". */
  expanded = $state("");
  /** Page 1 as it is now, read behind the page when new events arrived. */
  waiting = $state<EventsView | undefined>(undefined);
  /** Rows the last "new events" click brought in: each carries the fading dot. */
  fresh = $state<ReadonlySet<string>>(new Set());

  #read = 0;
  #behind = 0;

  clear(): void {
    this.targetId = "";
    this.view = undefined;
    this.readState = "idle";
    this.detail = "";
    this.q = "";
    this.groups = [];
    this.page = 1;
    this.pageSize = DEFAULT_EVENT_PAGE_SIZE;
    this.expanded = "";
    this.waiting = undefined;
    this.fresh = new Set();
  }

  /** How many events arrived since the rows on screen were read: the pill's number. */
  get newCount(): number {
    if (this.view === undefined || this.waiting === undefined) return 0;
    return Math.max(0, this.waiting.total - this.view.total);
  }

  get filtered(): boolean {
    return this.q.trim() !== "" || this.groups.length > 0;
  }

  /** Arrives on the page as a link or the rail asks. */
  arrive(targetId: string, ask: EventsAsk): void {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.targetId !== targetId) {
      this.clear();
      this.targetId = targetId;
    }
    const groups = inOrder(ask.groups ?? []);
    const next = {
      q: ask.q ?? "",
      groups: groups.length === EVENT_GROUPS.length ? [] : groups,
      page: ask.page ?? 1,
      pageSize: eventPageSize(ask.pageSize),
    };
    const same =
      this.view !== undefined &&
      next.q === this.q &&
      next.groups.join(",") === this.groups.join(",") &&
      next.page === this.page &&
      next.pageSize === this.pageSize;
    if (same) return;
    this.q = next.q;
    this.groups = next.groups;
    this.page = next.page;
    this.pageSize = next.pageSize;
    void this.load();
  }

  /** A visit from the rail: the log as it was left, re-read. */
  visit(targetId: string): void {
    if (this.targetId !== targetId || this.view === undefined) {
      this.arrive(targetId, {});
      return;
    }
    void this.load();
  }

  setFilters(change: {
    readonly q?: string;
    readonly groups?: readonly EventGroup[];
    readonly pageSize?: number;
  }): void {
    if (change.q !== undefined) this.q = change.q;
    if (change.groups !== undefined) {
      const groups = inOrder(change.groups);
      // Every group checked is all kinds, as none is (E7).
      this.groups = groups.length === EVENT_GROUPS.length ? [] : groups;
    }
    if (change.pageSize !== undefined)
      this.pageSize = eventPageSize(change.pageSize);
    this.page = 1;
    void this.load();
  }

  clearFilters(): void {
    this.setFilters({ q: "", groups: [] });
  }

  setPage(page: number): void {
    if (page === this.page) return;
    this.page = Math.max(1, page);
    void this.load();
  }

  toggle(eventId: string): void {
    this.expanded = this.expanded === eventId ? "" : eventId;
  }

  /** Reads the page the filters name; the rows on screen are replaced. */
  async load(): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.targetId !== targetId) return;
    const read = ++this.#read;
    this.#behind += 1;
    if (this.view === undefined) this.readState = "loading";
    const call = await this.#fetch(targetId, this.page);
    if (this.#host.viewTargetId !== targetId || read !== this.#read) return;
    if (call._tag === "Ok") {
      this.view = call.value;
      this.page = call.value.page;
      this.readState = "ready";
      this.detail = "";
      this.waiting = undefined;
      this.fresh = new Set();
      return;
    }
    if (call._tag === "Refused" && this.#expired(call.error)) return;
    this.detail =
      call._tag === "Unreachable"
        ? UNREACHABLE
        : detailOf(call.error, "This target's event log could not be read.");
    this.readState = "failed";
  }

  /**
   * New events were recorded (a live record frame): read page 1 behind the rows on screen,
   * for the pill. Nothing on screen moves.
   */
  async noteNew(): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.targetId !== targetId) return;
    if (this.view === undefined) {
      await this.load();
      return;
    }
    const behind = ++this.#behind;
    const read = this.#read;
    const call = await this.#fetch(targetId, 1);
    if (
      this.#host.viewTargetId !== targetId ||
      behind !== this.#behind ||
      read !== this.#read
    )
      return;
    if (call._tag === "Ok") this.waiting = call.value;
  }

  /** The pill: page 1 as it is now, the new rows on top with their dot. */
  showNew(): void {
    const waiting = this.waiting;
    if (waiting === undefined) return;
    const known = new Set(
      this.page === 1
        ? (this.view?.events ?? []).map((event) => event.eventId)
        : [],
    );
    const count = this.newCount;
    const fresh = waiting.events
      .slice(0, this.page === 1 ? waiting.events.length : count)
      .map((event) => event.eventId)
      .filter((id) => !known.has(id));
    this.view = waiting;
    this.page = 1;
    this.waiting = undefined;
    this.fresh = new Set(fresh);
    this.readState = "ready";
  }

  #fetch(targetId: string, page: number) {
    return this.#host.client.events(this.#host.serverUrl, targetId, {
      q: this.q,
      groups: this.groups,
      page,
      pageSize: this.pageSize,
    });
  }

  #expired(error: object & { readonly _tag: string }): boolean {
    if (error._tag !== "Unauthenticated") return false;
    this.#host.signOut("expired");
    return true;
  }
}
