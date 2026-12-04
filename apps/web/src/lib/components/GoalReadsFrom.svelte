<script lang="ts">
  /**
   * A goal's **Reads from** (surface tree ST4), in its Settings tab: the target's other goals
   * whose observations this goal reads as its own. Link adds one, Unlink removes one; each
   * acts at once — a link is not a versioned setting, and it takes effect at the goal's next
   * read, with no steer. The goals that read this one are named under it, read-only.
   *
   * A link is one-way and direct: this goal reads the linked goal's own observations, not
   * what that goal reads.
   */
  import type { GoalLinkView, GoalReadsView } from "@bit/contracts";

  import Banner from "./Banner.svelte";
  import Button from "./Button.svelte";
  import GoalStatusChip from "./GoalStatusChip.svelte";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app, editable }: { app: App; editable: boolean } = $props();

  let view = $state<GoalReadsView | undefined>(undefined);
  let detail = $state("");
  let busy = $state(false);
  let picked = $state("");

  const goalId = $derived(app.openGoalId);
  const targetId = $derived(app.viewTargetId);

  const take = (
    call:
      | Awaited<ReturnType<App["client"]["goalReads"]>>
      | Awaited<ReturnType<App["client"]["linkGoalRead"]>>
      | Awaited<ReturnType<App["client"]["unlinkGoalRead"]>>,
    forGoal: string,
    fallback: string,
  ): boolean => {
    if (app.openGoalId !== forGoal) return false;
    if (call._tag === "Unreachable") {
      detail = "No server answered at this address.";
      return false;
    }
    if (call._tag === "Refused") {
      if (call.error._tag === "Unauthenticated") {
        app.signOut("expired");
        return false;
      }
      const error: object = call.error;
      detail =
        "detail" in error && typeof error.detail === "string"
          ? error.detail
          : fallback;
      return false;
    }
    view = call.value;
    detail = "";
    return true;
  };

  const load = async (forGoal: string) => {
    if (forGoal === "") return;
    const call = await app.client.goalReads(app.serverUrl, targetId, forGoal);
    take(call, forGoal, "This goal's links could not be read.");
  };

  /**
   * A refusal means the list moved under the operator — another tab linked or unlinked (ST4
   * fix 1, RV-L2): read it again and show what is there now beside the server's sentence, as
   * the Facts and Constraints pages do.
   */
  const reread = async (call: Parameters<typeof take>[0], forGoal: string) => {
    if (call._tag !== "Refused" || app.openGoalId !== forGoal) return;
    const said = detail;
    const again = await app.client.goalReads(app.serverUrl, targetId, forGoal);
    if (again._tag === "Ok" && app.openGoalId === forGoal) {
      view = again.value;
      detail = said;
    }
  };

  $effect(() => {
    const forGoal = goalId;
    view = undefined;
    picked = "";
    void load(forGoal);
  });

  const link = async () => {
    if (picked === "" || busy) return;
    busy = true;
    const forGoal = goalId;
    try {
      const call = await app.client.linkGoalRead(
        app.serverUrl,
        targetId,
        forGoal,
        picked,
      );
      if (take(call, forGoal, "The link could not be made.")) picked = "";
      else await reread(call, forGoal);
    } finally {
      busy = false;
    }
  };

  const unlink = async (source: GoalLinkView) => {
    if (busy) return;
    busy = true;
    const forGoal = goalId;
    try {
      const call = await app.client.unlinkGoalRead(
        app.serverUrl,
        targetId,
        forGoal,
        source.goalId,
      );
      if (!take(call, forGoal, "The link could not be removed."))
        await reread(call, forGoal);
    } finally {
      busy = false;
    }
  };

  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };
  const goalPlace = (id: string): Place => ({
    kind: "goal",
    targetId,
    goalId: id,
    tab: "overview",
  });
</script>

<section class="reads" aria-labelledby="reads-from-title">
  <header>
    <h2 id="reads-from-title">Reads from</h2>
    <p class="sub">
      This goal's planner, goal agent and workers read the observations of the
      goals listed here as their own, each naming its goal. One-way: those goals
      do not read this one's. A change applies from the goal's next read.
    </p>
  </header>

  {#if detail !== ""}
    <Banner tone="danger">{detail}</Banner>
  {/if}

  {#if view === undefined}
    {#if detail === ""}
      <p class="quiet" role="status">Reading this goal's links…</p>
    {/if}
  {:else}
    {#if view.readsFrom.length === 0}
      <p class="quiet none">It reads only its own observations.</p>
    {:else}
      <ul class="list" aria-label="Goals this goal reads from">
        {#each view.readsFrom as source (source.goalId)}
          <li>
            <GoalStatusChip status={source.status} />
            <a
              class="title"
              href={pathOf(goalPlace(source.goalId))}
              title={source.title}
              onclick={(event) => follow(goalPlace(source.goalId), event)}
              >{source.title}</a
            >
            <Button
              size="sm"
              variant="quiet"
              disabled={busy || !editable}
              onclick={() => void unlink(source)}>Unlink</Button
            >
          </li>
        {/each}
      </ul>
    {/if}

    {#if editable}
      <div class="add">
        <label class="field-label" for="reads-from-pick"
          >Read another goal</label
        >
        <div class="add-row">
          <select
            id="reads-from-pick"
            value={picked}
            onchange={(event) => (picked = event.currentTarget.value)}
            disabled={busy || view.others.length === 0}
          >
            <option value=""
              >{view.others.length === 0
                ? "No other goal on this target"
                : "Pick a goal of this target"}</option
            >
            {#each view.others as other (other.goalId)}
              <option value={other.goalId}>{other.title}</option>
            {/each}
          </select>
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            disabled={picked === ""}
            onclick={() => void link()}>Link</Button
          >
        </div>
      </div>
    {/if}

    {#if view.readBy.length > 0}
      <p class="read-by">
        Read by:
        {#each view.readBy as reader, index (reader.goalId)}
          {#if index > 0}<span aria-hidden="true">, </span>{/if}<a
            href={pathOf(goalPlace(reader.goalId))}
            title={reader.title}
            onclick={(event) => follow(goalPlace(reader.goalId), event)}
            >{reader.title}</a
          >
        {/each}
      </p>
    {/if}
  {/if}
</section>

<style>
  .reads {
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-width: 900px;
    box-sizing: border-box;
    padding: 16px 18px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
  }
  header h2 {
    margin: 0 0 4px;
    color: var(--text-base);
    font: 530 14px/20px var(--font-sans);
  }
  .sub {
    margin: 0;
    max-width: 680px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .list {
    margin: 0;
    padding: 0;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    list-style: none;
  }
  .list li {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 6px 8px 6px 12px;
  }
  .list li + li {
    border-top: 1px solid var(--border-muted);
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
    text-decoration: none;
  }
  .title:hover {
    text-decoration: underline;
  }
  .field-label {
    display: block;
    margin-bottom: 6px;
    color: var(--text-base);
    font: 530 12px/16px var(--font-sans);
  }
  .add-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  select {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  select:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .read-by {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .read-by a {
    color: var(--text-muted);
  }
</style>
