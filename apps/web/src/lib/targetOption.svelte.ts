/**
 * What agents may do with what they reach through the target's in-scope hosts, on the Scope
 * page (round contexts4, A24 R10): the target's own option, how many follow it and how many
 * have one of their own, over the whole target.
 *
 * A pick is sent at once. **The page shows what the server holds**: the picked one only while
 * its answer is out, then the one a new read gives, and a refusal in the server's words.
 */
import type { ServiceOption, SurfaceContextsView } from "@bit/contracts";

import type { ServerClient } from "./client";

/** No answer came: what holds now is what the next read says, and then this goes. */
export const PICK_UNKNOWN =
  "No server answered, so it is not known whether it was set.";

/** Why a pick was not taken, or undefined when it was: beside both controls. */
export const refusedPick = (
  call: Awaited<ReturnType<ServerClient["setServicePermission"]>>,
): string | undefined =>
  call._tag === "Ok"
    ? undefined
    : call._tag === "Unreachable"
      ? PICK_UNKNOWN
      : "detail" in call.error && typeof call.error.detail === "string"
        ? call.error.detail
        : "Not set: the server refused it.";

export interface TargetOptionHost {
  readonly client: ServerClient;
  readonly serverUrl: string;
  readonly viewTargetId: string;
  /** An option was set here: what else on the page says it is read again. */
  readonly optionSet: () => Promise<void>;
  signOut(reason: "expired"): void;
}

export class TargetOptionState {
  readonly #host: TargetOptionHost;

  constructor(host: TargetOptionHost) {
    this.#host = host;
  }

  #targetId = "";
  view = $state.raw<SurfaceContextsView | undefined>(undefined);
  /** The last read of it failed: what is shown, if anything, is an earlier one's. */
  failed = $state(false);
  /** The option whose answer is out. */
  setting = $state<ServiceOption | undefined>(undefined);
  refusal = $state("");
  /** The reads, numbered: an answer older than the one on screen is dropped. */
  #asked = 0;
  #landed = 0;

  /**
   * By what decides for each: the target's option, its own, the service in front, or the
   * scope. One limited by the service in front holds neither its own option nor the target's.
   */
  readonly counts = $derived.by(() => {
    const counts = { follow: 0, own: 0, front: 0, scope: 0 };
    for (const { permission } of this.view?.contexts ?? []) {
      if (permission.because === "target") counts.follow += 1;
      else if (permission.because === "own") counts.own += 1;
      else if (permission.because === "front") counts.front += 1;
      else counts.scope += 1;
    }
    return counts;
  });

  /** Read on every visit of the page; another target's goes at once. */
  async load(targetId: string): Promise<void> {
    if (this.#targetId !== targetId) {
      this.#targetId = targetId;
      this.view = undefined;
      this.failed = false;
      this.setting = undefined;
    }
    this.refusal = "";
    await this.refresh();
  }

  /** Reads it again quietly: a read that fails leaves what is there. */
  async refresh(): Promise<void> {
    const targetId = this.#targetId;
    if (targetId === "") return;
    const asked = (this.#asked += 1);
    const call = await this.#host.client.surfaceContexts(
      this.#host.serverUrl,
      targetId,
      undefined,
    );
    if (this.#targetId !== targetId || asked < this.#landed) return;
    if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    this.#landed = asked;
    this.failed = call._tag !== "Ok";
    if (call._tag !== "Ok") return;
    this.view = call.value;
    if (this.refusal === PICK_UNKNOWN) this.refusal = "";
  }

  async set(option: ServiceOption): Promise<void> {
    const targetId = this.#targetId;
    if (
      this.setting !== undefined ||
      this.view === undefined ||
      option === this.view.target.option
    )
      return;
    this.setting = option;
    this.refusal = "";
    const call = await this.#host.client.setServicePermission(
      this.#host.serverUrl,
      targetId,
      { contextId: null, option },
    );
    if (this.#targetId !== targetId) return;
    // Taken or not, what the server holds is read before the pick is let go.
    await Promise.all([this.refresh(), this.#host.optionSet()]);
    if (this.#targetId !== targetId) return;
    this.setting = undefined;
    this.refusal = refusedPick(call) ?? "";
  }
}
