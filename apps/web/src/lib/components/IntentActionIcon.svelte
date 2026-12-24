<script lang="ts">
  /** The glyph of one thing to do with an intent, in its row's menu and on its page. */
  import type { IntentAction } from "../goalFormat";
  import {
    IconCheck,
    IconClose,
    IconExternal,
    IconPlay,
    IconRobot,
    IconStop,
    IconUndo,
  } from "../icons";

  let { action }: { action: IntentAction } = $props();
</script>

{#if action === "approve"}<IconCheck
    width="12"
    height="12"
  />{:else if action === "reject"}<IconClose
    width="11"
    height="11"
  />{:else if action === "suggest"}<IconRobot
    width="12"
    height="12"
  />{:else if action === "run" || action === "resume"}<IconPlay
    width="10"
    height="10"
  />{:else if action === "open_worker"}<IconExternal
    width="11"
    height="11"
  />{:else if action === "stop"}<IconStop
    width="10"
    height="10"
  />{:else}<IconUndo width="11" height="11" />{/if}
