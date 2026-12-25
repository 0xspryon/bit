<script lang="ts">
  /**
   * Why the waiting intents start in the order they do (round intentorder): the main agent's
   * reason and its round, said once — above the table in the Intents tab, under the question
   * on an intent's own page — where their places show.
   */
  import type { IntentRunOrder } from "@bit/contracts";

  let { order }: { order: IntentRunOrder } = $props();
</script>

<p data-run-order>
  <strong>Order set in round {order.roundNumber}</strong> · {order.reason}
</p>

<style>
  p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  strong {
    color: var(--text-base);
    font-weight: 500;
  }
</style>
