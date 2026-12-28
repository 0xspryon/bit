/**
 * The goal settings a screen is editing: one goal's (H6) or the target's goal defaults (H7).
 *
 * Server-fed and one record at a time per kind, like every other read on `App`: the record's
 * owner id (`defaultsTargetId`, `goalId`) says whose it is, and a late answer for a record the
 * operator has left is dropped. The *draft* — what the form holds before Save — is the form's
 * own (`GoalSettingsForm`); this holds what the server last said and how the last save went.
 *
 * **A stale save is a refusal to show, not a retry.** `version` guards both records: a save
 * made over a version another tab has since replaced is refused by the server with both
 * numbers. This keeps the operator's draft, says what happened, and offers Reload — which
 * replaces the draft with the record as it now stands. Nothing is merged on the operator's
 * behalf, because a merge of two people's settings is a decision.
 */
import type {
  GoalDefaultsView,
  GoalSettings,
  GoalSettingsView,
  SettingsProblem,
} from "@bit/contracts";

import type { Call, ServerClient } from "./client";

export type GoalSettingsReadState = "idle" | "loading" | "ready" | "failed";

/** What the state needs from the app around it. */
export interface GoalSettingsHost {
  readonly client: ServerClient;
  readonly serverUrl: string;
  readonly viewTargetId: string;
  signOut(reason: "expired"): void;
  /** A goal's settings were saved from here. */
  goalSaved(goalId: string): void;
}

/** A refusal the form shows under its bar. `stale` offers Reload. */
export interface SettingsRefusal {
  readonly detail: string;
  readonly stale: boolean;
  /** A `GoalSettingsInvalid` refusal's problems, each shown next to its field. */
  readonly problems: readonly SettingsProblem[];
}

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

export class GoalSettingsState {
  readonly #host: GoalSettingsHost;

  constructor(host: GoalSettingsHost) {
    this.#host = host;
  }

  /* ── The target's defaults ───────────────────────────────────────────────── */

  defaults = $state<GoalDefaultsView | undefined>(undefined);
  defaultsTargetId = $state("");
  defaultsState = $state<GoalSettingsReadState>("idle");
  defaultsDetail = $state("");

  /* ── One goal's settings ─────────────────────────────────────────────────── */

  goal = $state<GoalSettingsView | undefined>(undefined);
  goalId = $state("");
  goalState = $state<GoalSettingsReadState>("idle");
  goalDetail = $state("");

  /* ── The server's briefing ceiling ──────────────────────────────────────── */

  /**
   * The server's ceiling on a rendered briefing, in characters, once read: a fact about the
   * process (`GOAL_BRIEFING_MAX_CHARS`), shown read-only in H6 and T1. `undefined` until the
   * read lands or when it failed; the Briefing section then says "set by the server".
   */
  briefingCeiling = $state<number | undefined>(undefined);

  /** Reads the briefing ceiling, once per page load: it changes only with a restart. */
  async loadBriefingCeiling(): Promise<void> {
    if (this.briefingCeiling !== undefined) return;
    const call = await this.#host.client.briefingCeiling(this.#host.serverUrl);
    if (call._tag === "Ok") this.briefingCeiling = call.value.maxChars;
    else if (call._tag === "Refused" && call.error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
    }
  }

  /* ── Writes ─────────────────────────────────────────────────────────────── */

  /** A save, reset or save-as-defaults is with the server. */
  saving = $state(false);
  /** The last write's refusal, until the next write or reload. */
  refusal = $state<SettingsRefusal | undefined>(undefined);
  /** A sentence after a write that worked, for the bar's status line. */
  saved = $state("");

  /* ── The target's "Run at most (whole target)" (goal port W1) ──────────────── */

  /** Its save is with the server. Apart from the record's: it is not a goal setting. */
  runLimitSaving = $state(false);
  /** The last save's line: what was saved, or why it was refused. */
  runLimitLine = $state("");
  /** Whether {@link runLimitLine} is a refusal. */
  runLimitRefused = $state(false);

  /**
   * Saves the target's "Run at most (whole target)" and puts the answer into the records on
   * screen, so the defaults page and the goal's Settings tab say the new cap.
   */
  async saveRunLimit(maxConcurrent: number): Promise<boolean> {
    if (this.runLimitSaving) return false;
    const targetId = this.#host.viewTargetId;
    this.runLimitSaving = true;
    this.runLimitLine = "";
    this.runLimitRefused = false;
    try {
      const call = await this.#host.client.saveTargetRunLimit(
        this.#host.serverUrl,
        targetId,
        maxConcurrent,
      );
      if (this.#host.viewTargetId !== targetId) return false;
      if (call._tag === "Unreachable") {
        this.runLimitRefused = true;
        this.runLimitLine = UNREACHABLE;
        return false;
      }
      if (call._tag === "Refused") {
        if (call.error._tag === "Unauthenticated") {
          this.#host.signOut("expired");
          return false;
        }
        this.runLimitRefused = true;
        this.runLimitLine = detailOf(
          call.error,
          "Run at most (whole target) could not be saved.",
        );
        return false;
      }
      const saved = call.value.maxConcurrent;
      if (this.defaults !== undefined && this.defaultsTargetId === targetId)
        this.defaults = { ...this.defaults, targetMaxConcurrent: saved };
      if (this.goal !== undefined)
        this.goal = { ...this.goal, targetMaxConcurrent: saved };
      this.runLimitLine = `Saved: at most ${String(saved)} at once across this target's goals.`;
      return true;
    } finally {
      this.runLimitSaving = false;
    }
  }

  /** Forgets everything: a target change. */
  clear(): void {
    this.defaults = undefined;
    this.defaultsTargetId = "";
    this.defaultsState = "idle";
    this.defaultsDetail = "";
    this.runLimitLine = "";
    this.runLimitRefused = false;
    this.clearGoal();
  }

  /** Forgets the goal's record: another goal opened, or none. */
  clearGoal(): void {
    this.goal = undefined;
    this.goalId = "";
    this.goalState = "idle";
    this.goalDetail = "";
    this.saving = false;
    this.refusal = undefined;
    this.saved = "";
  }

  /** The answer's refusal, sorted: signed out leaves, stale is offered Reload. */
  #refused(error: { readonly _tag: string }, fallback: string): void {
    if (error._tag === "Unauthenticated") {
      this.#host.signOut("expired");
      return;
    }
    this.refusal = {
      detail: detailOf(error, fallback),
      stale:
        error._tag === "GoalSettingsConflict" &&
        "reason" in error &&
        error.reason === "stale",
      problems:
        error._tag === "GoalSettingsInvalid" && "problems" in error
          ? (error.problems as readonly SettingsProblem[])
          : [],
    };
  }

  async loadDefaults(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.defaultsTargetId !== targetId) {
      this.defaults = undefined;
      this.defaultsTargetId = targetId;
    }
    this.defaultsState = "loading";
    this.defaultsDetail = "";
    const call = await this.#host.client.goalDefaults(
      this.#host.serverUrl,
      targetId,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Unreachable") {
      this.defaultsState = "failed";
      this.defaultsDetail = UNREACHABLE;
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return;
      }
      this.defaultsState = "failed";
      this.defaultsDetail = detailOf(
        call.error,
        "This target's goal defaults could not be read.",
      );
      return;
    }
    this.defaults = call.value;
    this.defaultsState = "ready";
  }

  async loadGoal(targetId: string, goalId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.goalId !== goalId) {
      this.clearGoal();
      this.goalId = goalId;
    }
    this.goalState = "loading";
    this.goalDetail = "";
    const call = await this.#host.client.goalSettings(
      this.#host.serverUrl,
      targetId,
      goalId,
    );
    if (this.#host.viewTargetId !== targetId || this.goalId !== goalId) return;
    if (call._tag === "Unreachable") {
      this.goalState = "failed";
      this.goalDetail = UNREACHABLE;
      return;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        this.#host.signOut("expired");
        return;
      }
      this.goalState = "failed";
      this.goalDetail = detailOf(
        call.error,
        "This goal's settings could not be read.",
      );
      return;
    }
    this.goal = call.value;
    this.goalState = "ready";
  }

  /** Runs one write: one at a time, its refusal kept, its answer placed by `apply`. */
  async #write<A>(
    send: () => Promise<Call<A, { readonly _tag: string }>>,
    apply: (value: A) => void,
    fallback: string,
    done: string,
  ): Promise<boolean> {
    if (this.saving) return false;
    this.saving = true;
    this.refusal = undefined;
    this.saved = "";
    try {
      const call = await send();
      if (call._tag === "Unreachable") {
        this.refusal = { detail: UNREACHABLE, stale: false, problems: [] };
        return false;
      }
      if (call._tag === "Refused") {
        this.#refused(call.error, fallback);
        return false;
      }
      apply(call.value);
      this.saved = done;
      return true;
    } finally {
      this.saving = false;
    }
  }

  /** Saves the target's defaults over the version on screen. */
  saveDefaults(settings: GoalSettings): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    const version = this.defaults?.version ?? 0;
    return this.#write(
      () =>
        this.#host.client.saveGoalDefaults(this.#host.serverUrl, targetId, {
          settings,
          version,
        }),
      (value: GoalDefaultsView) => {
        if (this.#host.viewTargetId !== targetId) return;
        this.defaults = value;
        this.defaultsTargetId = targetId;
        this.defaultsState = "ready";
      },
      "These goal defaults could not be saved.",
      `Saved as v${String(version + 1)}.`,
    );
  }

  /** Saves the open goal's settings over the version on screen. */
  saveGoal(settings: GoalSettings): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    const goalId = this.goalId;
    const version = this.goal?.version ?? 0;
    return this.#write(
      () =>
        this.#host.client.saveGoalSettings(
          this.#host.serverUrl,
          targetId,
          goalId,
          { settings, version },
        ),
      (value: GoalSettingsView) => this.#placeGoal(targetId, goalId, value),
      "This goal's settings could not be saved.",
      "Saved. Planner changes apply from the next round, the default worker from the next worker that starts.",
    );
  }

  /** Copies the target's current defaults over the open goal's settings. */
  resetGoal(): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    const goalId = this.goalId;
    const version = this.goal?.version ?? 0;
    return this.#write(
      () =>
        this.#host.client.resetGoalSettings(
          this.#host.serverUrl,
          targetId,
          goalId,
          { version },
        ),
      (value: GoalSettingsView) => this.#placeGoal(targetId, goalId, value),
      "This goal's settings could not be reset.",
      "Reset to the goal defaults.",
    );
  }

  /** The open goal's saved settings become the target's defaults. */
  saveGoalAsDefaults(): Promise<boolean> {
    const targetId = this.#host.viewTargetId;
    const goalId = this.goalId;
    const goalVersion = this.goal?.version ?? 0;
    const defaultsVersion = this.goal?.defaultsVersion ?? 0;
    return this.#write(
      () =>
        this.#host.client.saveGoalSettingsAsDefaults(
          this.#host.serverUrl,
          targetId,
          goalId,
          { goalVersion, defaultsVersion },
        ),
      (value: {
        readonly goal: GoalSettingsView;
        readonly defaults: GoalDefaultsView;
      }) => {
        this.#placeGoal(targetId, goalId, value.goal);
        if (this.#host.viewTargetId === targetId) {
          this.defaults = value.defaults;
          this.defaultsTargetId = targetId;
          this.defaultsState = "ready";
        }
      },
      "These settings could not be saved as the goal defaults.",
      `Saved as goal defaults v${String(defaultsVersion + 1)}.`,
    );
  }

  #placeGoal(targetId: string, goalId: string, value: GoalSettingsView): void {
    if (this.#host.viewTargetId !== targetId || this.goalId !== goalId) return;
    this.goal = value;
    this.goalState = "ready";
    this.#host.goalSaved(goalId);
  }

  /** Puts away a refusal or a saved line: the operator edited again. */
  acknowledge(): void {
    this.refusal = undefined;
    this.saved = "";
  }
}
