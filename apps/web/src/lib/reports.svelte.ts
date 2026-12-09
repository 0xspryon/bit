/**
 * The operator's decisions on a report whose review failed (findings loop F6b-1, A9b): the
 * one web item of the report pipeline. Three runs of a stage gave no verdict, or the stage
 * could not run, and bit stopped retrying: **Re-run** gives the stage a fresh session,
 * **Accept** stores the finding as the reviewer's acceptance would, **Return** sends the
 * report back to its worker with the operator's notes. Each is one call; the goal's intents
 * are re-read afterwards. Server-fed: nothing here decides a state.
 */
import type { AgentFolderHost } from "./agentFolder.svelte";

const UNREACHABLE = "No server answered at this address.";

export type ReportAction = "rerun" | "accept" | "return";

const FALLBACK: Record<ReportAction, string> = {
  rerun: "The report could not be checked again.",
  accept: "The report could not be accepted.",
  return: "The report could not be returned.",
};

export class ReportDecisions {
  readonly #host: AgentFolderHost;
  /** Called after a decision was taken, or refused: the caller re-reads what it shows. */
  readonly #changed: () => void;

  constructor(host: AgentFolderHost, changed: () => void) {
    this.#host = host;
    this.#changed = changed;
  }

  /** The report a decision is in flight on; "" when none is. */
  busy = $state("");
  /** Why the last decision on a report was not taken, by report id. */
  refusals = $state<Record<string, string>>({});

  /** Takes one decision; true when the server took it. */
  async decide(
    reportId: string,
    action: ReportAction,
    notes?: string,
  ): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.busy !== "") return false;
    this.busy = reportId;
    try {
      const call = await this.#host.client.decideReport(
        this.#host.serverUrl,
        targetId,
        reportId,
        notes === undefined ? { action } : { action, notes },
      );
      if (call._tag === "Unreachable") {
        this.refusals = { ...this.refusals, [reportId]: UNREACHABLE };
        return false;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.#host.signOut("expired");
          return false;
        }
        const error: object = call.error;
        this.refusals = {
          ...this.refusals,
          [reportId]:
            "detail" in error && typeof error.detail === "string"
              ? error.detail
              : FALLBACK[action],
        };
        // The report moved under the operator (decided in another tab): show what is there.
        this.#changed();
        return false;
      }
      const rest = { ...this.refusals };
      delete rest[reportId];
      this.refusals = rest;
      this.#changed();
      return true;
    } finally {
      this.busy = "";
    }
  }
}
