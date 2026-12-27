<script lang="ts">
  /**
   * Who saved a fact or a constraint the operator said in a goal chat (round savepause1):
   * the goal agent, with a link to the chat their message is in.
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
  >Saved by the goal agent, from <a
    href={pathOf(chat)}
    title={from.goalTitle ?? undefined}
    onclick={(event) => {
      if (!routedInApp(event)) return;
      event.preventDefault();
      onplace(chat);
    }}>your message</a
  ></span
>

<style>
  a {
    color: var(--text-muted);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
</style>
