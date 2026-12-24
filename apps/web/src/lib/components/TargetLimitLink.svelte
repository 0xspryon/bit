<script lang="ts">
  /**
   * Where the limit that refused a Run or a Resume is raised (round runlimit): beside that
   * refusal in its dialog, and only for the target's own limit — no other refusal is lifted
   * there. Following it closes the dialog.
   */
  import type { App } from "../app.svelte";
  import PlaceLink from "./PlaceLink.svelte";

  let { app, onclose }: { app: App; onclose: () => void } = $props();
</script>

{#if app.atTargetLimit}
  <PlaceLink
    {app}
    place={{
      kind: "targetSettings",
      targetId: app.viewTargetId,
      page: "goal-defaults",
    }}
    onfollow={() => {
      onclose();
      app.openTargetSettings();
    }}>Raise it in Target settings › Goal defaults</PlaceLink
  >
{/if}
