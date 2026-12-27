<script lang="ts">
  /**
   * Where the operator said a fact or a constraint the goal agent saved for them (round
   * savepause1, A26 S1): "You said in <goal>", linked to the chat their message is in. The
   * page shows their words under it.
   */
  import type { SavedFromChat } from "@bit/contracts";

  import { pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let {
    from,
    targetId,
    onplace,
  }: {
    from: SavedFromChat;
    targetId: string;
    onplace: (place: Place) => void;
  } = $props();

  const chat = $derived<Place>({
    kind: "goal",
    targetId,
    goalId: from.goalId,
    tab: "chat",
    session: from.goalSessionId,
  });
</script>

<span
  ><b>You said</b> in
  <a
    href={pathOf(chat)}
    title={from.goalTitle ?? undefined}
    onclick={(event) => {
      if (!routedInApp(event)) return;
      event.preventDefault();
      onplace(chat);
    }}>{from.goalTitle ?? from.goalId}</a
  ></span
>

<style>
  b {
    color: var(--text-base);
    font-weight: 500;
  }
  a {
    display: inline-block;
    max-width: 330px;
    overflow: hidden;
    color: var(--text-muted);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-overflow: ellipsis;
    text-underline-offset: 2px;
    vertical-align: bottom;
    white-space: nowrap;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
</style>
