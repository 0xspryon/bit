<script lang="ts">
  /**
   * Add a definition (A10 T8, bug-forge D): a help panel over the Agents list, not a form.
   * The operator creates the file in their own editor; the panel says where it goes, fills a
   * template from the role and name picked here, checks the name as it is typed — a–z, 0–9
   * and hyphens, at most 64, no hyphen first or last, and not one already loaded — and ends
   * with Refresh. It creates nothing, so closing it loses nothing.
   *
   * Roles come from `@bit/prompts`' role list, so a role added there (a later slice's
   * `triager`) is offered here with no change to this panel.
   */
  import { AGENT_NAME, type PromptRole } from "@bit/contracts";
  import { ROLES, agentFileText } from "@bit/prompts";

  import CopyButton from "./CopyButton.svelte";
  import { IconClose, IconFolder } from "../icons";

  let {
    folder,
    names,
    checking,
    onrefresh,
    onclose,
  }: {
    /** `agents/`'s absolute path. */
    folder: string;
    /** The names bit holds already. */
    names: ReadonlySet<string>;
    checking: boolean;
    onrefresh: () => void;
    onclose: () => void;
  } = $props();

  let role = $state<PromptRole>("challenger");
  let name = $state("");
  const fieldId = $props.id();

  let shown = $derived(name.trim() === "" ? "my-agent" : name.trim());
  let message = $derived.by(() => {
    const typed = name.trim();
    if (typed === "")
      return { tone: "quiet", text: "Type a name to check it." };
    if (!AGENT_NAME.test(typed))
      return {
        tone: "bad",
        text: "a name is a–z, 0–9 and hyphens, at most 64, with no hyphen first or last",
      };
    if (names.has(typed))
      return {
        tone: "bad",
        text: `${typed} is taken: bit holds a definition of that name. Pick another, or both files are not offered.`,
      };
    return {
      tone: "ok",
      text: `${typed} is free. bit offers it after the next Refresh.`,
    };
  });
  let template = $derived(
    agentFileText({
      name: shown,
      role,
      description: "What it looks for, in one line.",
      persona:
        "The agent's standing instructions, in your words.\nbit appends it to the system prompt, as written.",
    }),
  );
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === "Escape") onclose();
  }}
/>

<aside class="panel" aria-labelledby="{fieldId}-title">
  <header>
    <h2 id="{fieldId}-title">Add a definition</h2>
    <button type="button" class="close" aria-label="Close" onclick={onclose}
      ><IconClose width="14" height="14" /></button
    >
  </header>
  <div class="scroll">
    <p class="lead">
      A definition is one Markdown file in the folder. bit has no editor for it:
      write it in yours.
    </p>

    <section class="step">
      <h3><span class="n">1</span>Create a file in the folder</h3>
      <div class="path">
        <IconFolder width="13" height="13" /><span class="mono"
          >{folder}/{shown}.md</span
        >
      </div>
      <p class="note">
        Any file name ending in <span class="mono">.md</span>. The name inside
        the file is what bit uses.
      </p>
    </section>

    <section class="step">
      <h3><span class="n">2</span>Start from this template</h3>
      <p class="label">Role</p>
      <div class="roles" role="radiogroup" aria-label="Role">
        {#each ROLES as each (each.id)}
          <button
            type="button"
            role="radio"
            aria-checked={role === each.id}
            class={["role", role === each.id && "on"]}
            onclick={() => (role = each.id)}
          >
            <span class="mono">{each.id}</span>
            <span class="role-label">{each.label}</span>
          </button>
        {/each}
      </div>
      <p class="note">
        The role decides what the agent may do — its tools and its credential —
        and where it can be picked.
      </p>
      <label class="label" for="{fieldId}-name">Name</label>
      <input
        id="{fieldId}-name"
        class={["name", message.tone === "bad" && "bad"]}
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="pagination-caps"
        bind:value={name}
        aria-describedby="{fieldId}-check"
      />
      <p
        id="{fieldId}-check"
        class={["check", message.tone]}
        aria-live="polite"
      >
        {message.text}
      </p>
      <div class="template">
        <div class="template-head">
          <span class="mono">{shown}.md</span>
          <CopyButton
            text={template}
            label="Copy template"
            words="Copy template"
          />
        </div>
        <pre class="mono">{template}</pre>
      </div>
      <dl class="fields">
        <div>
          <dt class="mono">name</dt>
          <dd>
            a name is a–z, 0–9 and hyphens, at most 64, with no hyphen first or
            last; unique in the folder.
          </dd>
        </div>
        <div>
          <dt class="mono">role</dt>
          <dd>{ROLES.map((each) => each.id).join(", ")}.</dd>
        </div>
        <div>
          <dt class="mono">description</dt>
          <dd>one line, shown in lists and pickers.</dd>
        </div>
      </dl>
    </section>

    <section class="step">
      <h3><span class="n">3</span>Save it, then Refresh</h3>
      <div class="refresh-row">
        <button
          type="button"
          class="refresh"
          disabled={checking}
          onclick={onrefresh}>{checking ? "Checking…" : "Refresh"}</button
        >
        <p class="note">
          bit also checks 10 s after launch. A file that breaks a rule shows
          under
          <em>not offered</em>, with the reason.
        </p>
      </div>
    </section>
  </div>
</aside>

<style>
  .panel {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    width: min(500px, 100%);
    box-sizing: border-box;
    border-left: 1px solid var(--border-base);
    background: var(--bg-base);
    box-shadow: -12px 0 32px rgb(0 0 0 / 0.18);
  }
  header {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    padding: 20px 20px 12px;
  }
  h2 {
    margin: 0;
    color: var(--text-base);
    font: 530 16px/22px var(--font-sans);
  }
  .close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
  }
  .scroll {
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding: 4px 20px 24px;
    overflow-y: auto;
  }
  .lead {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .step {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .n {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 50%;
    font: 500 11px/1 var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .path {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-deep);
    color: var(--icon-muted);
    font: 400 12px/16px var(--font-mono);
    white-space: nowrap;
  }
  .path .mono {
    overflow: hidden;
    color: var(--text-base);
    text-overflow: ellipsis;
  }
  .note {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .label {
    margin: 4px 0 0;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .roles {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .role {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 6px 9px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-mono);
    cursor: pointer;
  }
  .role:hover {
    background: var(--overlay-hover);
  }
  .role.on {
    border-color: var(--text-base);
    background: var(--bg-layer-02);
  }
  .role-label {
    color: var(--text-muted);
    font: 400 11px/14px var(--font-sans);
  }
  .name {
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    outline: none;
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
  }
  .name:focus {
    border-color: var(--border-focus);
  }
  .name.bad {
    border-color: var(--state-border-danger);
  }
  .check {
    margin: 0;
    font: 400 12px/16px var(--font-sans);
  }
  .check.quiet {
    color: var(--text-faint);
  }
  .check.ok {
    color: var(--text-muted);
  }
  .check.bad {
    color: var(--state-fg-danger);
  }
  .template {
    border: 1px solid var(--border-base);
    border-radius: 6px;
    overflow: hidden;
  }
  .template-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 6px 6px 12px;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
  }
  pre {
    margin: 0;
    padding: 12px;
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 12px/20px var(--font-mono);
    white-space: pre-wrap;
  }
  .fields {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
  }
  .fields div {
    display: flex;
    gap: 6px;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .fields dt {
    flex: none;
    color: var(--text-base);
  }
  .fields dd {
    margin: 0;
  }
  .refresh-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .refresh {
    flex: none;
    height: 32px;
    padding: 0 14px;
    border: 1px solid var(--bg-inverse);
    border-radius: 6px;
    background: var(--bg-inverse);
    color: var(--bg-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .refresh:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
