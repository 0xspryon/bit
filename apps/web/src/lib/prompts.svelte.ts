/**
 * Target settings › Agents and › Briefs (A10 T2–T7), as the server last said.
 *
 * `GoalSettingsState`'s shape: server-fed, one record at a time per kind, each with its
 * owner (`indexTargetId`, `itemKey`) so a late answer for a page the operator has left is
 * dropped. The *draft* — the text being edited before Save — is the editor's own
 * (`PromptEditor.svelte`); this holds what the server last said and how the last write went.
 *
 * **A concurrent save is a block, not a retry** (T7). Every save names the version its
 * editor started from; one made over a version another tab has since saved is refused
 * `PromptConflict`, and this keeps the draft, says who saved and when, and offers **Reload**
 * (the saved text replaces the draft) or **Compare** (the saved text is read and shown beside
 * the draft; Save then keeps the draft by saving over the version just read).
 */
import type {
  DefinitionUse,
  NewDefinitionDraft,
  AgentDefinitionDetail,
  AgentDefinitionDraft,
  BriefDetail,
  PromptPartName,
  PromptPartState,
  PromptProblem,
  PromptTemplate,
  PromptsIndexView,
} from "@bit/contracts";

import type { Call, ServerClient } from "./client";

/**
 * `missing`: the server answered `PromptNotFound` — an id bit never had, or one it does not
 * offer yet (the challenger, a brief whose moment does not exist). The editor shows that,
 * never a form (fix 1, M3).
 */
export type PromptsReadState =
  "idle" | "loading" | "ready" | "failed" | "missing";

/** The parts whose text bit changed since the edit: what "Use bit's new text" resets. */
export const changedParts = (
  parts: readonly PromptPartState[],
): readonly PromptPartName[] =>
  parts.flatMap((part) => (part.state === "changed" ? [part.part] : []));

/** A 409 on a row action, in the editor's words (T7). */
const CONFLICT_WORDS =
  "This was saved in another tab since you opened it, so nothing was changed. The list has been read again.";

/** What the state needs from the app around it. */
export interface PromptsHost {
  readonly client: ServerClient;
  readonly serverUrl: string;
  readonly viewTargetId: string;
  signOut(reason: "expired"): void;
}

/** A save refused by the server's checks or its version guard. */
export interface PromptRefusal {
  readonly detail: string;
  /** `PromptInvalid`'s problems, each in the editor's words. */
  readonly problems: readonly PromptProblem[];
}

/** A save refused because another tab saved first (A10 T7). */
export interface PromptConflictState {
  /** The version the server holds now. */
  readonly current: number;
  readonly savedAt: number | null;
  readonly savedBy: string | null;
}

/** The record an editor shows: a definition or a brief. */
export type PromptItem =
  | { readonly kind: "definition"; readonly detail: AgentDefinitionDetail }
  | { readonly kind: "brief"; readonly detail: BriefDetail };

const UNREACHABLE = "No server answered at this address.";

const detailOf = (error: object, fallback: string): string =>
  "detail" in error && typeof error.detail === "string"
    ? error.detail
    : fallback;

/** The key an item is held under: `definition:<id>` or `brief:<id>`. */
export const itemKeyOf = (kind: "definition" | "brief", id: string): string =>
  `${kind}:${id}`;

export class PromptsState {
  readonly #host: PromptsHost;

  constructor(host: PromptsHost) {
    this.#host = host;
  }

  /* ── The index (T2, T2b) ────────────────────────────────────────────────── */

  index = $state<PromptsIndexView | undefined>(undefined);
  indexTargetId = $state("");
  indexState = $state<PromptsReadState>("idle");
  indexDetail = $state("");
  /** The definition whose "Use bit's new text" is with the server, from the index. */
  indexBusy = $state("");
  /** Why the index's last row action failed. */
  indexActionDetail = $state("");

  /* ── One editor (T3, T4) ────────────────────────────────────────────────── */

  item = $state<PromptItem | undefined>(undefined);
  /** Whose record {@link item} is, `definition:<id>` or `brief:<id>`, on {@link itemTargetId}. */
  itemKey = $state("");
  itemTargetId = $state("");
  itemState = $state<PromptsReadState>("idle");
  itemDetail = $state("");
  /**
   * Moves every time the editor's draft must be dropped for the server's text: a load, a
   * save, a reset, a Reload. The editor keys its draft on it.
   */
  generation = $state(0);

  /** A save or reset is with the server. */
  saving = $state(false);
  refusal = $state<PromptRefusal | undefined>(undefined);
  conflict = $state<PromptConflictState | undefined>(undefined);
  /**
   * The saved record read for Compare, while it is open. Save then goes over its version,
   * keeping the draft.
   */
  compare = $state<PromptItem | undefined>(undefined);
  /** A sentence after a write that worked. */
  saved = $state("");
  /**
   * Set when the form is about to be re-read for the server's text (a write that worked, a
   * Reload): the new form puts focus on its heading rather than leaving it on the page
   * (fix 1, L7), and clears this.
   */
  focusHeading = $state(false);

  /** Forgets everything: a target change or sign-out. */
  clear(): void {
    this.index = undefined;
    this.indexTargetId = "";
    this.indexState = "idle";
    this.indexDetail = "";
    this.indexBusy = "";
    this.indexActionDetail = "";
    this.clearItem();
  }

  /** Forgets the open editor's record. */
  clearItem(): void {
    this.item = undefined;
    this.itemKey = "";
    this.itemTargetId = "";
    this.itemState = "idle";
    this.itemDetail = "";
    this.saving = false;
    this.acknowledge();
  }

  /** Puts away a refusal, a conflict, Compare and the saved line. */
  acknowledge(): void {
    this.refusal = undefined;
    this.conflict = undefined;
    this.compare = undefined;
    this.saved = "";
  }

  #unauthenticated(error: { readonly _tag: string }): boolean {
    if (error._tag !== "Unauthenticated") return false;
    this.#host.signOut("expired");
    return true;
  }

  async loadIndex(targetId: string): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    if (this.indexTargetId !== targetId) {
      this.index = undefined;
      this.indexTargetId = targetId;
    }
    this.indexState = "loading";
    this.indexDetail = "";
    const call = await this.#host.client.prompts(
      this.#host.serverUrl,
      targetId,
    );
    if (this.#host.viewTargetId !== targetId) return;
    if (call._tag === "Unreachable") {
      this.indexState = "failed";
      this.indexDetail = UNREACHABLE;
      return;
    }
    if (call._tag === "Refused") {
      if (this.#unauthenticated(call.error)) return;
      this.indexState = "failed";
      this.indexDetail = detailOf(
        call.error,
        "This target's agents and briefs could not be read.",
      );
      return;
    }
    this.index = call.value;
    this.indexState = "ready";
  }

  /** Reads one definition's or brief's record for its editor. */
  async loadItem(
    targetId: string,
    kind: "definition" | "brief",
    id: string,
  ): Promise<void> {
    if (this.#host.viewTargetId !== targetId) return;
    const key = itemKeyOf(kind, id);
    if (this.itemKey !== key || this.itemTargetId !== targetId) {
      this.clearItem();
      this.itemKey = key;
      this.itemTargetId = targetId;
    }
    this.itemState = "loading";
    this.itemDetail = "";
    const call = await this.#read(targetId, kind, id);
    if (this.#host.viewTargetId !== targetId || this.itemKey !== key) return;
    if (call._tag === "Unreachable") {
      this.itemState = "failed";
      this.itemDetail = UNREACHABLE;
      return;
    }
    if (call._tag === "Refused") {
      if (this.#unauthenticated(call.error)) return;
      this.itemState =
        call.error._tag === "PromptNotFound" ? "missing" : "failed";
      this.itemDetail = detailOf(
        call.error,
        kind === "definition"
          ? `The agent definition '${id}' could not be read.`
          : `The brief '${id}' could not be read.`,
      );
      return;
    }
    this.item = call.value;
    this.itemState = "ready";
    this.generation += 1;
  }

  async #read(
    targetId: string,
    kind: "definition" | "brief",
    id: string,
  ): Promise<Call<PromptItem, { readonly _tag: string }>> {
    if (kind === "definition") {
      const call = await this.#host.client.agentDefinition(
        this.#host.serverUrl,
        targetId,
        id,
      );
      return call._tag === "Ok"
        ? { _tag: "Ok", value: { kind, detail: call.value } }
        : call;
    }
    const call = await this.#host.client.brief(
      this.#host.serverUrl,
      targetId,
      id,
    );
    return call._tag === "Ok"
      ? { _tag: "Ok", value: { kind, detail: call.value } }
      : call;
  }

  /** The version a save goes over: Compare's, while it is open, else the one on screen. */
  get baseVersion(): number {
    return (this.compare ?? this.item)?.detail.version ?? 0;
  }

  /** Whether Save is blocked by a concurrent save that has not been resolved (T7). */
  get blocked(): boolean {
    return this.conflict !== undefined && this.compare === undefined;
  }

  /** Runs one write against the open item. */
  async #write(
    send: (
      targetId: string,
    ) => Promise<Call<PromptItem, { readonly _tag: string }>>,
    fallback: string,
    done: string,
  ): Promise<boolean> {
    const item = this.item;
    const targetId = this.itemTargetId;
    const key = this.itemKey;
    if (this.saving || item === undefined) return false;
    this.saving = true;
    this.refusal = undefined;
    this.saved = "";
    try {
      const call = await send(targetId);
      if (this.itemKey !== key || this.itemTargetId !== targetId) return false;
      if (call._tag === "Unreachable") {
        this.refusal = { detail: UNREACHABLE, problems: [] };
        return false;
      }
      if (call._tag === "Refused") {
        const error = call.error;
        if (this.#unauthenticated(error)) return false;
        if (error._tag === "PromptConflict") {
          const conflict = error as unknown as {
            readonly current: number;
            readonly savedAt: number | null;
            readonly savedBy: string | null;
          };
          this.compare = undefined;
          this.conflict = {
            current: conflict.current,
            savedAt: conflict.savedAt,
            savedBy: conflict.savedBy,
          };
          return false;
        }
        this.refusal = {
          detail: detailOf(error, fallback),
          problems:
            error._tag === "PromptInvalid" && "problems" in error
              ? (error.problems as readonly PromptProblem[])
              : [],
        };
        return false;
      }
      this.item = call.value;
      this.itemState = "ready";
      this.conflict = undefined;
      this.compare = undefined;
      this.focusHeading = true;
      this.generation += 1;
      this.saved = done;
      return true;
    } finally {
      this.saving = false;
    }
  }

  /** Saves the open definition's draft over {@link baseVersion}. */
  saveDefinition(
    draft: Omit<AgentDefinitionDraft, "version">,
  ): Promise<boolean> {
    const item = this.item;
    if (item?.kind !== "definition") return Promise.resolve(false);
    const id = item.detail.id;
    const version = this.baseVersion;
    return this.#write(
      async (targetId) => {
        const call = await this.#host.client.saveAgentDefinition(
          this.#host.serverUrl,
          targetId,
          id,
          { ...draft, version },
        );
        return call._tag === "Ok"
          ? { _tag: "Ok", value: { kind: "definition", detail: call.value } }
          : call;
      },
      "This agent definition could not be saved.",
      "Saved. The next message bit sends uses it, in running goals too.",
    );
  }

  /** Saves the open brief's draft over {@link baseVersion}. */
  saveBrief(text: PromptTemplate): Promise<boolean> {
    const item = this.item;
    if (item?.kind !== "brief") return Promise.resolve(false);
    const id = item.detail.id;
    const version = this.baseVersion;
    return this.#write(
      async (targetId) => {
        const call = await this.#host.client.saveBrief(
          this.#host.serverUrl,
          targetId,
          id,
          { text, version },
        );
        return call._tag === "Ok"
          ? { _tag: "Ok", value: { kind: "brief", detail: call.value } }
          : call;
      },
      "This brief could not be saved.",
      "Saved. The next brief bit sends uses it.",
    );
  }

  /**
   * Reset to built-in, or Use bit's new text: bit's text over this target's edit, over the
   * version on screen. The draft is dropped.
   */
  resetItem(
    done = "bit's text is back in use.",
    parts?: readonly PromptPartName[],
  ): Promise<boolean> {
    const item = this.item;
    if (item === undefined) return Promise.resolve(false);
    const version = item.detail.version;
    return this.#write(
      async (targetId) => {
        if (item.kind === "definition") {
          const call = await this.#host.client.resetAgentDefinition(
            this.#host.serverUrl,
            targetId,
            item.detail.id,
            parts === undefined ? { version } : { version, parts: [...parts] },
          );
          return call._tag === "Ok"
            ? { _tag: "Ok", value: { kind: "definition", detail: call.value } }
            : call;
        }
        const call = await this.#host.client.resetBrief(
          this.#host.serverUrl,
          targetId,
          item.detail.id,
          { version },
        );
        return call._tag === "Ok"
          ? { _tag: "Ok", value: { kind: "brief", detail: call.value } }
          : call;
      },
      "bit's text could not be put back.",
      done,
    );
  }

  /** T7's Reload: the saved text replaces the draft. */
  async reload(): Promise<void> {
    const item = this.item;
    if (item === undefined) return;
    const id = item.detail.id;
    this.acknowledge();
    this.focusHeading = true;
    await this.loadItem(this.itemTargetId, item.kind, id);
  }

  /** T7's Compare: reads the saved text to show beside the draft. Save then keeps the draft. */
  async startCompare(): Promise<void> {
    const item = this.item;
    if (item === undefined) return;
    const targetId = this.itemTargetId;
    const key = this.itemKey;
    const call = await this.#read(targetId, item.kind, item.detail.id);
    if (this.itemKey !== key || this.itemTargetId !== targetId) return;
    if (call._tag === "Ok") {
      this.compare = call.value;
      return;
    }
    if (call._tag === "Refused" && this.#unauthenticated(call.error)) return;
    this.refusal = {
      detail:
        call._tag === "Unreachable"
          ? UNREACHABLE
          : detailOf(call.error, "The saved text could not be read."),
      problems: [],
    };
  }

  /**
   * A row action on the index: "Use bit's new text" (the row's changed parts) or Reset (a
   * row that cannot be read, every part). It goes **straight to the server with the version
   * the row showed** (fix 1, L10): if the record changed since, the server answers 409 and
   * the row says so in the editor's words. The index is read again either way.
   */
  async resetFromIndex(
    targetId: string,
    kind: "definition" | "brief",
    id: string,
    version: number,
    parts?: readonly PromptPartName[],
  ): Promise<void> {
    if (this.indexBusy !== "") return;
    this.indexBusy = itemKeyOf(kind, id);
    this.indexActionDetail = "";
    try {
      const call =
        kind === "definition"
          ? await this.#host.client.resetAgentDefinition(
              this.#host.serverUrl,
              targetId,
              id,
              parts === undefined
                ? { version }
                : { version, parts: [...parts] },
            )
          : await this.#host.client.resetBrief(
              this.#host.serverUrl,
              targetId,
              id,
              { version },
            );
      if (call._tag !== "Ok") {
        if (call._tag === "Refused" && this.#unauthenticated(call.error))
          return;
        this.indexActionDetail =
          call._tag === "Unreachable"
            ? UNREACHABLE
            : call.error._tag === "PromptConflict"
              ? CONFLICT_WORDS
              : detailOf(call.error, "bit's text could not be put back.");
      }
    } finally {
      this.indexBusy = "";
      await this.loadIndex(targetId);
    }
  }

  /* ── Custom challengers and workers (goal-loop slices 4a, 5b, A10 T8/T9) ── */

  /** New agent definition's refusal: the server's problems, shown by their fields. */
  createRefusal = $state<PromptRefusal | undefined>(undefined);
  /**
   * A chain editor's "New challenger definition…" or a worker picker's "New worker
   * definition…" (slice 5b): Agents opens its dialog on arrival, with that role chosen.
   */
  newDefinitionRequested = $state<false | "challenger" | "worker">(false);
  creating = $state(false);

  /**
   * Creates a custom challenger or worker by duplicating one, then reads the index again. Answers
   * the new definition's id, or `undefined` when it was refused (see {@link createRefusal}).
   */
  async createDefinition(
    targetId: string,
    draft: NewDefinitionDraft,
  ): Promise<string | undefined> {
    if (this.creating) return undefined;
    this.creating = true;
    this.createRefusal = undefined;
    try {
      const call = await this.#host.client.createAgentDefinition(
        this.#host.serverUrl,
        targetId,
        draft,
      );
      if (call._tag === "Ok") {
        await this.loadIndex(targetId);
        return call.value.id;
      }
      if (call._tag === "Refused" && this.#unauthenticated(call.error))
        return undefined;
      this.createRefusal = {
        detail:
          call._tag === "Unreachable"
            ? UNREACHABLE
            : detailOf(call.error, "The definition could not be created."),
        problems:
          call._tag === "Refused" && call.error._tag === "PromptInvalid"
            ? call.error.problems
            : [],
      };
      return undefined;
    } finally {
      this.creating = false;
    }
  }

  /** Where a definition is used, for the archive dialog; `undefined` if unreadable. */
  async definitionUsage(
    targetId: string,
    id: string,
  ): Promise<readonly DefinitionUse[] | undefined> {
    const call = await this.#host.client.agentDefinitionUsage(
      this.#host.serverUrl,
      targetId,
      id,
    );
    if (call._tag === "Ok") return call.value.uses;
    if (call._tag === "Refused") this.#unauthenticated(call.error);
    return undefined;
  }

  /**
   * Archives or restores a custom definition — from the index or from its editor's ··· menu
   * (slice 4a fix 1, decision 5) — then reads the index again. An editor open on it takes
   * the answered record in place, without a new generation: the text did not change, so an
   * unsaved draft in it stays.
   */
  async archiveDefinition(
    targetId: string,
    id: string,
    version: number,
    archived: boolean,
  ): Promise<boolean> {
    if (this.indexBusy !== "") return false;
    this.indexBusy = itemKeyOf("definition", id);
    this.indexActionDetail = "";
    try {
      const call = await this.#host.client.archiveAgentDefinition(
        this.#host.serverUrl,
        targetId,
        id,
        { version, archived },
      );
      if (call._tag === "Ok") {
        if (
          this.itemTargetId === targetId &&
          this.itemKey === itemKeyOf("definition", id) &&
          this.item?.kind === "definition"
        )
          this.item = { kind: "definition", detail: call.value };
        return true;
      }
      if (call._tag === "Refused" && this.#unauthenticated(call.error))
        return false;
      this.indexActionDetail =
        call._tag === "Unreachable"
          ? UNREACHABLE
          : call.error._tag === "PromptConflict"
            ? CONFLICT_WORDS
            : detailOf(
                call.error,
                archived
                  ? "It could not be archived."
                  : "It could not be restored.",
              );
      return false;
    } finally {
      this.indexBusy = "";
      await this.loadIndex(targetId);
    }
  }
}
