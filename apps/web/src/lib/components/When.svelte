<script lang="ts">
  /**
   * A date as the app says it (bug-forge C2 fix 1, build 3): "today 09:24", "yesterday
   * 18:02", then a short date ({@link dayText}), with the full date and time on hover and in
   * `datetime`.
   */
  import { dayText, fullDateText } from "../dates";

  let { at, now }: { at: number; now?: number | undefined } = $props();
</script>

<time datetime={new Date(at).toISOString()} title={fullDateText(at)}
  >{dayText(at, now)}</time
>
