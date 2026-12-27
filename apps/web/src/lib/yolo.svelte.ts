/**
 * The open goal's YOLO mode (round yolo1): turning it on and off, its dialog, and what was
 * decided for the operator, newest first, as the server last said.
 *
 * Server-fed, one goal at a time; an answer for a goal the operator has left is dropped.
 */
import type { GoalView, WaitingDecisionView } from "@bit/contracts";

import type { AgentFolderHost } from "./agentFolder.svelte";

const UNREACHABLE = "No server answered at this address.";

/** What the state needs from the app around it. */
export interface YoloHost extends AgentFolderHost {
  readonly openGoalId: string;
  /** The goal as the server answered the switch. */
  placed(goal: GoalView): void;
  /** The server refused: the goal may have moved, so it is read again. */
  stale(goalId: string): void;
}

export class YoloState {
  readonly #host: YoloHost;

  constructor(host: YoloHost) {
    this.#host = host;
  }

  decisions = $state<readonly WaitingDecisionView[]>([]);
  /** Why the last read of them failed; what is on screen is then the read before it. */
  decisionsDetail = $state("");
  /** The dialog the switch opens: Prepare in chat, or Turn on now. */
  dialogOpen = $state(false);
  busy = $state(false);
  /** Why the last press changed nothing; in the dialog while it is open, else beside the switch. */
  detail = $state("");
  /** The refusal is about the fallback main agent, which the goal's settings name. */
  needsFallback = $state(false);
  #reading = false;
  #again = false;

  clear(): void {
    this.decisions = [];
    this.decisionsDetail = "";
    this.dialogOpen = false;
    this.busy = false;
    this.detail = "";
  }

  openDialog(): void {
    this.detail = "";
    this.dialogOpen = true;
  }

  closeDialog(): void {
    if (this.busy) return;
    this.dialogOpen = false;
    this.detail = "";
  }

  /** Turns it on or off; true when the server did. A refusal says what is missing. */
  async set(on: boolean): Promise<boolean> {
    const { viewTargetId: targetId, openGoalId: goalId } = this.#host;
    if (targetId === "" || goalId === "" || this.busy) return false;
    const here = () =>
      this.#host.viewTargetId === targetId && this.#host.openGoalId === goalId;
    this.busy = true;
    this.detail = "";
    this.needsFallback = false;
    const call = await this.#host.client.setGoalYolo(
      this.#host.serverUrl,
      targetId,
      goalId,
      { on },
    );
    if (!here()) return false;
    this.busy = false;
    if (call._tag === "Unreachable") {
      this.detail = UNREACHABLE;
      return false;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return false;
      }
      this.detail =
        "detail" in call.error && typeof call.error.detail === "string"
          ? call.error.detail
          : `YOLO mode could not be turned ${on ? "on" : "off"}.`;
      this.needsFallback =
        call.error._tag === "YoloRefused" &&
        (call.error.reason === "no_fallback" ||
          call.error.reason === "fallback_unusable");
      this.#host.stale(goalId);
      return false;
    }
    this.dialogOpen = false;
    this.#host.placed(call.value);
    return true;
  }

  /** Reads the decisions. A read asked for while one runs is made after it, once. */
  async load(goalId: string): Promise<void> {
    const targetId = this.#host.viewTargetId;
    if (targetId === "" || this.#host.openGoalId !== goalId) return;
    if (this.#reading) {
      this.#again = true;
      return;
    }
    this.#reading = true;
    const call = await this.#host.client.goalDecisions(
      this.#host.serverUrl,
      targetId,
      goalId,
    );
    this.#reading = false;
    const again = this.#again;
    this.#again = false;
    if (
      this.#host.viewTargetId === targetId &&
      this.#host.openGoalId === goalId
    ) {
      if (call._tag === "Ok") {
        this.decisions = call.value.decisions;
        this.decisionsDetail = "";
      } else if (
        call._tag === "Refused" &&
        call.error._tag === "Unauthenticated"
      ) {
        this.#host.signOut("expired");
        return;
      } else {
        this.decisionsDetail =
          "What was decided for you could not be read again, so this may be out of date.";
      }
    }
    if (again && this.#host.openGoalId !== "")
      void this.load(this.#host.openGoalId);
  }
}
