/**
 * The operator's actions on a positive whose triage is pending (findings loop F4, A9b K6),
 * and the read of one triager session (A7 E9).
 *
 * A pending positive is the one place on the goal's page that only the operator moves:
 * Re-triage, Mark valid, or Dismiss with a reason. Each is one call, answered with the
 * claim as it now stands; the goal's intents are re-read afterwards, since a decision may
 * complete the intent or reopen it. Server-fed: nothing here decides a state.
 */
import type { TriageSessionView, TriageView } from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";
import type { Call } from "./client";

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class TriageState {
  readonly #host: AgentFolderHost;
  /** Called after a decision was taken: the caller re-reads what it shows. */
  readonly #changed: () => void;

  constructor(host: AgentFolderHost, changed: () => void) {
    this.#host = host;
    this.#changed = changed;
  }

  /** The claim an action is in flight on; "" when none is. */
  busy = $state("");
  /** Why the last action on a claim was not taken, by claim id. */
  refusals = $state<Record<string, string>>({});
  /**
   * A check the operator just started, by claim id: how many runs the claim then had, the new
   * one counted, and when the claim they pressed on had last changed.
   */
  started = $state<Record<string, { runs: number; seen: number }>>({});

  /**
   * Whether a check of a claim is running: the triager still has it, or the operator just
   * asked again. That holds until the page has re-read the claim with the run ended (or
   * decided): a re-read that still shows the claim as it was before the click does not end it.
   * A check that failed before it had a run leaves none, but the claim has changed since.
   */
  checking(
    triage: Pick<TriageView, "triageId" | "status" | "runs" | "updatedAt">,
  ): boolean {
    const asked = this.started[triage.triageId];
    return (
      triage.status === "running" ||
      triage.runs.some((run) => run.endedAt === null) ||
      (asked !== undefined &&
        triage.runs.length < asked.runs &&
        triage.updatedAt <= asked.seen)
    );
  }

  /** One check session as it was last read, and why a read failed. */
  session = $state<TriageSessionView | undefined>(undefined);
  sessionRunId = $state("");
  sessionDetail = $state("");

  async #act(
    triageId: string,
    run: (
      url: string,
      targetId: string,
    ) => Promise<Call<TriageView, object & { readonly _tag: string }>>,
    fallback: string,
  ): Promise<TriageView | undefined> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.busy !== "") return undefined;
    this.busy = triageId;
    try {
      const call = await run(this.#host.serverUrl, targetId);
      if (call._tag === "Unreachable") {
        this.refusals = { ...this.refusals, [triageId]: UNREACHABLE };
        return undefined;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.#host.signOut("expired");
          return undefined;
        }
        this.refusals = {
          ...this.refusals,
          [triageId]: detailOf(call.error, fallback),
        };
        // The claim moved under the operator (decided in another tab): show what is there.
        this.#changed();
        return undefined;
      }
      const rest = { ...this.refusals };
      delete rest[triageId];
      this.refusals = rest;
      this.#changed();
      return call.value;
    } finally {
      this.busy = "";
    }
  }

  async retriage({
    triageId,
    updatedAt,
  }: Pick<TriageView, "triageId" | "updatedAt">): Promise<boolean> {
    const now = await this.#act(
      triageId,
      (url, targetId) => this.#host.client.retriage(url, targetId, triageId),
      "The re-triage could not be started.",
    );
    if (now === undefined) return false;
    // The answer names the new run when the server had opened it already; otherwise it is
    // the one after those listed.
    this.started = {
      ...this.started,
      [triageId]: {
        runs: now.runs.some((run) => run.endedAt === null)
          ? now.runs.length
          : now.runs.length + 1,
        seen: updatedAt,
      },
    };
    return true;
  }

  async markValid(triageId: string): Promise<boolean> {
    return (
      (await this.#act(
        triageId,
        (url, targetId) =>
          this.#host.client.markTriageValid(url, targetId, triageId),
        "The positive could not be marked valid.",
      )) !== undefined
    );
  }

  async dismiss(triageId: string, reason: string): Promise<boolean> {
    return (
      (await this.#act(
        triageId,
        (url, targetId) =>
          this.#host.client.dismissTriage(url, targetId, triageId, reason),
        "The positive could not be dismissed.",
      )) !== undefined
    );
  }

  /** Reads one check session; a late answer for another run is dropped. */
  async openSession(runId: string): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "") return;
    this.sessionRunId = runId;
    this.session = undefined;
    this.sessionDetail = "";
    const call = await this.#host.client.triageSession(
      this.#host.serverUrl,
      targetId,
      runId,
    );
    if (this.sessionRunId !== runId || this.#host.viewTargetId !== targetId)
      return;
    if (call._tag === "Unreachable") {
      this.sessionDetail = UNREACHABLE;
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return;
      }
      this.sessionDetail = detailOf(
        call.error,
        "This check session could not be read.",
      );
      return;
    }
    this.session = call.value;
  }

  closeSession(): void {
    this.sessionRunId = "";
    this.session = undefined;
    this.sessionDetail = "";
  }
}
