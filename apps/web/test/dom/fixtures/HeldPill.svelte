<!--
  A settings pill whose value the test does not hold: picks land in it as a settings form's
  draft would take them, so the picker's rail follows (fuq, R1-L1's ask on a rail move).
-->
<script lang="ts">
  import type {
    HarnessInstanceView,
    ModelPill,
    PromptRole,
  } from "@bit/contracts";

  import ModelPillPicker from "../../../src/lib/components/ModelPillPicker.svelte";

  let {
    start,
    instances,
    role,
    label,
  }: {
    start: ModelPill;
    instances: readonly HarnessInstanceView[];
    role: PromptRole;
    label: string;
  } = $props();

  // svelte-ignore state_referenced_locally
  let value = $state<ModelPill>(start);
</script>

<ModelPillPicker
  {value}
  {instances}
  {role}
  {label}
  onchange={(next: ModelPill) => (value = next)}
/>
