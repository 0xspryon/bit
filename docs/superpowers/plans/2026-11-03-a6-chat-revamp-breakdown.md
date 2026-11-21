# A6 chat revamp — task breakdown for delegates

> **2026-11-21 (goal port C1): historical as to harnesses.** bit no longer drives OpenCode;
> its harnesses are Claude Code instances (`HARNESS_INSTANCES`) and Pi. What this document
> says about OpenCode records the design and measurements of the time, not current behaviour.

The design is `docs/superpowers/design/A6-auto-load.dc.html` (screens D1–D8; the caption
under each screen is the designer's intent). This file is temporary: every compromise that
outlives it is recorded **in code** as a comment starting `V2(chat):` at the site that
makes it. `grep -rn "V2(chat):" apps packages` lists them.

## Rules for every task

- Read `AGENTS.md` first. Bun 1.4.3, strict ESM, Effect v4 (check installed types), Effect
  Schema, contracts browser-safe, `effect/sql` with tagged-template SQL, append-only
  migrations.
- Each delegate first **surveys what already exists** (much of D1, D2, D5, D6 is built:
  `screens/AutoLoad.svelte`, `screens/Assets.svelte`, `HarnessDialog.svelte`,
  `ContextMeter.svelte`, `Markdown.svelte`), then writes its own plan, then implements.
- Gates before hand-off: `bun run typecheck`, `bun run test`, `bun run lint`,
  `bun run format:check`, `bun run build`; `bun run test:persistence` for any SQL.
- A task that makes a listed compromise writes the `V2(chat):` comment given in its brief,
  at the site, naming what V1 does and what the proper V2 does.
- UI is verified from tablet width up, never phone.
- **Before any task runs in a worktree, the uncommitted S4/S5 work on `main` must be
  committed** (a worktree starts from the last commit and does not copy edits).

## Decisions already made (do not reopen)

- **Harness is pinned** to a conversation after its first message. Picking another harness
  in the modal opens a new session.
- **Model and reasoning switch freely within that harness, including mid-run** (D6). The
  switch is applied at once; the harness takes it from its next model call. The session row
  holds the current model only.
- **Agent is pinned** after the first message. The agent decides the prompt a conversation
  uses, and comes from a generic registry so more agents and prompt editing (a future
  dashboard) are data changes, not code changes.
- **Follow-ups stay harness-queued** (`queued` steer). **Send now** is a `preemptive`
  steer. **Stop** really interrupts the harness.
- **Live streaming** like T3: full accumulated text per item, coalesced at ~50 ms, the
  finished block replaces it; partials are never stored.
- **Uploads, simple:** GIF/JPEG/PNG/WebP images (HEIC/HEIF refused), 10 MiB per image,
  50 MiB per file, 100 per message, one multipart request, saved in the session's working
  directory, path line on every harness, images inline (Claude image blocks / OpenCode
  `files`), `text/plain` and PDF also as OpenCode `files`. Attachment chip with a copy-path
  button. Reload renders from the harness transcript.
- **Compaction** is each harness's default. **Rewind** is out.
- **Attachment lines match T3 Code** (operator, 2026-11-05, reversing U13 Step 0's marker
  decision): one plain `[Attached … is saved at: <path>]` line per file after a blank line,
  nothing for a message without files. Five review rounds showed wording cannot stop a
  forgery, the sealed block cost about 400 tokens per message, and neither T3 nor OpenCode
  guards against look-alikes. The block's design is a `V2(chat):` note in
  `harness/attachments.ts`.
- **Policy gate removed 2026-11-06 at the operator's request, to be redone later.** Both
  harnesses' pre-execution gates are gone: Claude Code's `PreToolUse` hook
  (`policy/claudeCodeGate.ts`, `plugins/claudeCodeGate.ts`), OpenCode's policy plugin
  (`policy/install.ts`, `plugins/policyHook.ts`), the policy service with its unauthenticated
  `/api/v1/policy/decide` route and audit file (`policy/service.ts`), `AgentHarness.installGate`,
  the live transcript's `action.denied` items, the `*_ungated` refusals (`import_ungated`,
  `goal_ungated`, `planning_ungated`, `workspace_ungated`), the Claude Code 2.1.295 build
  floor that existed for the hook's `onFailure: "block"`, and the spikes that only proved the
  gate (`policyDemo.ts`, `milestoneProof.ts`). **The last commit with the gate is `635c1fc`**
  (F12, which also made the built server find it); read the old implementation back with
  `git show 635c1fc:apps/server/src/policy/install.ts` and its siblings. Each driver has a
  `V2(chat):` note where the gate was installed, as do `liveAgentSessions.ts`,
  `planSupervisor.ts`, `run/supervisor.ts` and `harness/roleDirectory.ts`.

  Kept, because they are not the policy: the rule that a non-worker session's directory is
  outside the workspace (now `harness/roleDirectory.ts`, refused as `*_directory_unusable`;
  it also guards OpenCode's per-directory MCP set) and the `isWithin` and
  `resolveThroughSymlinks` checks that `createTarget` and the upload store share; A7-Q's
  `AskUserQuestion` setup; bit's MCP endpoint and its credentials; and the session, recovery
  and OpenCode location code.

  **Permissions now** follow the operator's rule, "run OC/CC as if I launched it". Claude
  Code keeps `permissionMode: "dontAsk"` and the operator's `user`/`project`/`local`
  settings, and bit pre-approves only its own MCP servers (`allowedTools: mcp__<name>`)
  and, for the importer alone (`fetchesPages`), `WebFetch`. This was measured with
  `spike/permissionProbe.ts` on haiku under the operator's real settings. With `dontAsk`
  alone, Read, Glob and a read-only `echo` ran, while Write, WebFetch (including inside the
  `web-fetch` sub-agent) and an MCP tool were refused. With the two pre-approvals, the MCP
  tool and the page read ran and Write was still refused. An operator deny rule still
  removes a pre-approved tool. `bypassPermissions` was not taken.

  **Consequence:** a worker can no longer write files or run commands that are not
  read-only unless the operator's settings allow them. The gate's permissive policy used to
  allow every call. OpenCode follows the operator's `opencode.json`: bit writes no config
  and sets no `permission`, and the serve child inherits `HOME` but no `OPENCODE_*`
  variable.

## Tasks

Sizes: S ≈ half a day, M ≈ a day. Arrows are hard dependencies.

### Foundation (server and contracts)

**F1 — Agent registry (M).** A generic `AgentDefinition`: id, label, one-line "what it can
write", the prompt it is opened with, and the MCP authority profile its credential grants.
One entry, the importer; `importerPrompt.ts` assembles from it. Record `agent_id` on the
import session row (new migration) and expose the registry in contracts for the chip. The
agent is fixed once the first message is sent.
`V2(chat):` at the registry — agents are code-defined and pinned per session; V2 stores
prompts as editable, versioned data (the dashboard), and allows switching agent
per message, which means re-scoping the session's MCP credential and re-sending the new
agent's prompt mid-session.

**F2 — Generic error modal (S).** Built on `Modal.svelte`/`ConfirmAction.svelte`: title,
the server's sentence, one dismiss action. Used by F4, F5, U3.

**F3 — `AgentHarness.switchModel` (M).** `switchModel(sessionId, model, options)` on the
seam. OpenCode: `api.session.switchModel({ sessionID, model: Model.Ref })` with the
variant on the ref. Claude Code: `query.setModel(model)` and
`query.applyFlagSettings({ effortLevel })` on the live query; for a session not held live,
the new model applies at its next resume (`record.model`). Stub harness too. Include a short
probe (in `spike/`, like `steeringProbe.ts`) that switches **mid-turn** on both harnesses
and records when the change takes effect; if a harness refuses mid-turn, that harness holds
the switch until idle and says so. Known already (OpenCode source, read by an earlier
thread): `switchModel` takes effect at the next step boundary, the new model is sent the
full stored history, reasoning from a different model is dropped on Anthropic and OpenAI
Responses providers, and a smaller window can fire OpenCode's auto-compaction on the next
step. T3 applies every in-session switch on the _next turn_, never mid-turn, so Claude Code
mid-turn behaviour is genuinely unmeasured.

**F4 — Model switch for a running conversation (M), F3 → F4.** From F3 and its review: the live-session
registry keeps its own copy of the model besides the row, so update both; a Claude Code
`switchModel` refused with `SESSION_NOT_FOUND_TAG`/404 means "not live — update the row, the
next resume uses it"; OpenCode's switch 404 has no tag (check the status); `switchModel`
requires a catalogue model id — OpenCode's `modelOf`/`openCodeVariantOf` decode with
`decodeUnknownSync` and **throw** on a malformed id, so validate catalogue membership and
resolve options before calling (or map the decode failure to a typed error); the stub's
`recordModelSwitches()` is there for the tests. From F3's second review: run switches **one at a time per
conversation** in F4 — two concurrent OpenCode HTTP switches can reach the server in one
order and complete in the other, so a row written on each completion could disagree with
the server; and a queued switch's wait has no bound of its own on Claude Code (a hung CLI
makes a burst time out one after another), so refuse or coalesce a switch while one is in
flight. An endpoint for importer
and goal conversations: refuse a different harness, re-resolve options against the new
model (`explicitModelOptionSelections`, report `droppedModelOptionIds`), call
`switchModel`, and only then update `model` / `model_options` on the row. A failure leaves
the row unchanged and is shown through F2.

**F5 — Real Stop and Send now (M).** Also, from F4's last review: after a restart, a message or a
switch addressed to an _older_ import id in a reopen chain (I1 when I3 is the newest run)
is not followed to the newest run — `send` would reopen the same Claude Code session a
second time while I3 holds it, and a switch reports success on a row nothing reads. Refuse
(or redirect) an import id that is not its session's newest confirmed run in both `send`
and `switchFrom`, using the `latest_import_id` subquery. Stop calls `interruptSession` for the importer and goal
conversations (today `importerSessions.svelte.ts:710` only flips a browser flag). The
message endpoint takes `urgency: "queued" | "preemptive"`; the composer shows **Send now**
beside Send while a turn runs. Record what an interrupt does to messages still in each
harness's queue.
`V2(chat):` at the urgency handling — Send now lands at the next step boundary, so a tool
call already running finishes first; V2 adds "stop and send" once interrupt-with-queue is
measured.

**F6 — Streaming contract and coalescer (S).** A partial state on `LiveItem` (stable item
id, `streaming: true`, full text so far) and a server-side coalescer (~50 ms, full text per
flush, final flush on block end). Partials go on the live stream only, never to storage.
`V2(chat):` at the coalescer — a reconnect catches up from finished blocks only, so a block
being written shows nothing until it ends; V2 resumes the in-flight block.

**F7 — OpenCode deltas (S), F6 → F7.** Feed `session.text.delta` and reasoning deltas into
the coalescer; `session.text.ended` / `reasoning.ended` close the item
(`openCodeClient.ts:496` today reads only `ended`).

**F8 — Claude Code partial messages (S), F6 → F8.** From F6's review: the `blockId` on each delta must
equal the one on the finished block — derive it from the `stream_event`'s `message.id`
plus the content-block index, and recover the index from the stream, not from the block's
position in the CLI's split `assistant` message. Confirm an interrupted turn's `result`
carries an outcome (the coalescer ends open blocks on it) and whether the CLI emits an
`assistant` message for a cut block. `includePartialMessages: true`; handle
`text_delta` and `thinking_delta` `stream_event`s; the `assistant` message closes the
items. Check the outcome watch and usage mapping still read the same events.

**F9 — Uploads, server (M).** Multipart on the conversation message endpoint; validate type,
size and count (HEIC refused with a reason); write into the session's working directory;
the harness `prompt` gains attachments: Claude Code image blocks in the `SDKUserMessage`,
OpenCode `files: [{ uri }]` for images, `text/plain` and PDF; the
`[Attached … is saved at: <path>]` line on every harness.
`V2(chat):` at the endpoint — one request with no upload lifecycle: no signed URLs, no
pending state or sweep, browser MIME trusted after the allow-list, no compression, no
HEIC; V2 is T3's signed, size-pinned two-step upload with sniffing and compression.
`V2(chat):` at the Claude Code delivery — non-image files reach it as a path only; V2
inlines `text/plain` and PDF as document blocks.

**F10 — One renderer for live and replay (M). While reshaping the conversation view, make
`ImporterConversationView` a union keyed on `continuation` so `refusal` exists only on
`refused` (F1 review: today the invariant holds by convention, and a `refused` without a
refusal would leave the composer enabled).** Spec S6: replay produces the same
normalised items as live, through `ChatItem`, including per-turn model and timestamps from
the harness transcript (needed by U4's turn footer). Blocks U4–U6.

### UI (design screens)

**U1 — D1 Assets empty state (S).** "No scope authored", **Auto-load scope…** and **Add an
entry by hand**; the "last importer session … Continue that session" strip; on a target
with entries, **Auto-load…** moves into the Scope tab header.

**U2 — D2 new session (S), F1 → U2.** Heading, lead, composer, and the two suggestion chips
as pre-written first messages. Composer chips read "Importer on <model>".

**U3 — D6 harness modal wording and in-session switching (S), F4 → U3.** From F4's review: a message
already running finishes on the old model — `applied: "live"` means _from the next model
call_, so word the confirmation that way (measured: a turn sent before the switch still
answered on the old model). A message sent behind an in-flight switch can wait up to ~90 s
in the worst case (successor open, then `setModel`, context-limit read and
`applyFlagSettings`, each bounded by the control timeout) — show that it is waiting.
Refusals are `ConversationModelRefused` (409, with a sentence) → the F2 `ErrorDialog`. Footer: "This
session stays on <harness> — picking another harness opens a new one. Models and reasoning
inside it can change at any time, including mid-run." Choosing a model in an open session
calls F4; choosing another harness opens a new session.

**U4 — D3/D4 transcript layout (M), F10 → U4.** From U3's review: a harness error (e.g. OpenCode's
"Free usage limit reached") currently shows only as "The importer wrote nothing in reply" —
show the harness's own error sentence in the thread (as text, marked). From F10's review (decided): a steer sent while a
turn runs is drawn where the operator sent it but marked **queued** until the server says
the harness took it (a later `result` names it in `user_message_uuids`); then it reads as
an ordinary operator turn. Pair a tool call with its result across that boundary so a
result that lands after the steer still folds into its call's row. The turn footer's model must come from the transcript, not
the session row: after a switch every replayed turn is labelled with the current model
(`ImporterChat.svelte:275`), but each assistant entry records the model that answered it. Agent prose full width, no bubble; operator
turns boxed with "You · 18:02"; consecutive tool calls collapse to one muted line
("Ran 3 commands · write_scope_entry, record_asset") with parameters and output one click
away; reasoning collapses to one truncated line (markdown); turn footer
"Importer · <model> · 41s"; record-write states kept.

**U5 — Live streaming in the thread (S), F6 + U4 → U5.** From U4's last fix round: a reload while Claude Code is partway through a
text block shows "The harness holds this message and no reply to it." until the block
finishes (the CLI writes a block only once complete, and partials from before the reload are
not resent) — show the turn as in progress ("writing…") instead. From F6: request the live stream with `?partials=1`;
replace by `blockId` and never add a partial's `id` to the shown-ids set; when the session
goes idle, hide "writing…" for any partial with no finished block; on stream reopen, drop
every partial (finished blocks replayed after a gap carry no `blockId`). From F7's live run (GLM 5.3): `session.reasoning.ended` arrives only at the
step's end, so a thinking partial would show "writing…" for the whole reply — treat a
thinking partial as done once a reply partial of the same message starts (the `blockId`
prefix is the message id). A thinking block over the 4,000-character cap stops growing while
the model keeps thinking (seen frozen ~30 s) — show it as truncated rather than as still
writing. Apply partial updates by item id,
"writing…" indicator, markdown over partial text with unclosed fences handled. From F8's review: a retried API call (new `message_start`, non-streaming
fallback, refusal `supersedes`) leaves the first attempt's block unfinished; the turn's end
flushes it, so at turn end drop any partial that has no finished block.

**U6 — D3 Stop pill and Send now (S), F5 + U4 → U6.** Show Stop whenever the **server** says the
conversation is running (`sessionStatus` / the live stream), not only while a message the
operator sent is unanswered — today the web decides from accepted messages
(`importerSessions.svelte.ts:~192`), so a turn the CLI starts itself (a background task's
notification turn) cannot be stopped from the browser (F5 R4 review). Also: after a
`background_stopped` answer with `working: true`, the "may still be running" notice is
cleared only by the turn watch, so it can stay until the next turn ends — clear it from
`sessionStatus.background` going false (F5 R6 review). Background work counts too:
`sessionStatus.background` is true while a background subagent or shell the agent started is
still running, outside any turn, and a Stop then answers `background_stopped` (F5 R5 review).

**U7 — D7 agent chip (S), F1 → U7.** Chip and list from the registry ("only agent", what
it can write); locked once the conversation has started. Today the chip is hardcoded text "Importer"
(`ImporterChat.svelte`, `agent-chip`): read the session's `agentId` instead, and decide what
it shows for a session whose agent this build no longer defines (the composer is already
refused with the server's sentence, F1 `609da09`). Also from F1's review: `startWith` checks
the agent's authority role on every open path — keep that when the chip can choose.

**U8 — D5 sessions list (M).** From U3's review: a new empty session's URL becomes
`/assets/estate`, and so does the session menu's "Start a new session" — give a new session
a URL that keeps the operator on the importer page. The server half of S9 is done (`d0d82a2`:
`AgentHarness.sessionTitle`, `import/importerTitle.ts`, nullable `title` in the
contract); this task is the web half. Spec S9: session named from the harness title (with its five
constraints), the write summary ("7 in · 3 out · 14 assets"), the model it ended on, the
date, **Start a new session**; an older session read-only until the operator types.
**U8b — A7 Agent sessions page (M), U8 → U8b.** Split out of U8 (2026-11-05) so each is reviewed on its own. Builds A7's E1, E2, E5 and E6
(`docs/superpowers/design/A7-agent-sessions.html`) on the existing `screens/AgentSessions.svelte`:

- grouping and filters replace that page's "no grouping, no filters" rule;
- Active is grouped Needs you / Running / Idle, with a second line of what each session is
  doing (last tool, call count);
- Active/Ended/All tabs with counts, a Needs you toggle with an "N more hidden" line, an
  agent filter and a text filter;
- Ended is grouped by day with outcome marks (completed, stopped by you, failed with
  "resumable", empty), and a deleted surface is struck through but its transcript still opens;
- **server-side pagination** for Ended: 25/50/100 rows, range and total, and each day's full
  count on every page;
- the sidebar entry under Operations: a warning count of sessions waiting on you, falling back
  to a quiet active count.
  "Needs you" stays empty until A7-Q lands.
  **Built (2026-11-05):** the Needs you plumbing is in place end to end; A7-Q only sets
  `waiting` per row in `apps/server/src/http/agentSessions.ts` (`unionAgentSessions`, see its
  `V2(chat):` note), including the planner's "approve a plan" state, which no round status
  records today.

**U9 — D3 context meter (S).** Ring and token count in the crumb bar, clickable to show what
fills the window: Claude Code's `getContextUsage()` categories; on OpenCode, tokens and
window only.

**U10 — D8 markdown, framing (S).** Task lists, blockquotes with their source line, tables at
thread width, code blocks with filename and a Copy button, long unbreakable lines scroll in
their own block within the 800 px measure.

**U11 — D8 syntax highlighting (S).** Monochrome, by weight and tone. New dependency; T3 pins
Shiki to the Oniguruma WASM engine because the JS regex engine can hang.

**U12 — D8 flow figures (S), U10 → U12. Decided: T3's approach.** Agents write
` ```mermaid ` fences, rendered with **`pele`** (T3 `^1.8.0`; OpenCode pins `1.7.0`),
not mermaid.js. The fence leaves the sanitised markdown pipeline as plain code; a Svelte
component for `language-mermaid` draws it client-side. Lazy `import("pele/lazy")`, cached,
with per-diagram-type loads (T3 `apps/web/src/components/chat/MermaidDiagram.tsx:11-42`).
Mount with `links: false, images: false, zoom: false`; **re-sanitise the SVG** with a
private DOMPurify (`USE_PROFILES: { svg, svgFilters }`, `FORBID_TAGS: a, image,
foreignObject, style`, `FORBID_ATTR: href, xlink:href, src, srcset`; T3 `:154-167`) —
OpenCode skips this pass and bit must not, because importer text is attacker-controlled.
While streaming, show the code until the fence is closed (T3 `isClosedCodeFence`,
`MarkdownCodeBlock.logic.ts:44-66`), then draw once. Theme through `--pele-*` CSS
variables mapped to bit's tokens, so light/dark flips without redrawing. Errors: "Unable
to render diagram" with the source, a Show code / Show diagram toggle, Copy copies the
source. `overflow-x: auto`, SVG `max-width: 100%`. Out of V1: KaTeX labels and the expand
dialog. New dependencies: `pele`, `dompurify`.

**U13 — Uploads in the composer (M), F2 + F9 → U13.** **Step 0 (from F9's last review):** in
`upload/uploads.ts:537-543`, a `writeSync` that throws partway leaves a partial
`.incoming-<uuid>` file in `uploads/` (the temporary is never recorded in `made`) — remove
it via `removeOwn`, and add a test; also add a test that fails if only the dev/ino half of
the pre-write check (`:501`) is removed. **Also step 0 (operator decision): mark real attachment lines so pasted
look-alikes can't pass as attachments to the agent** — e.g. a per-message random marker on
the server-written attachment block that the agent is told about in that same message
(text a page author cannot know in advance), with the replay parser requiring it too. From F9's review: Bun answers a body over 128 MiB
that declares its length with an **empty 413** before the server can send a sentence —
the browser's `FormData` declares its length, so turn a 413 into a sentence through F2.
Replayed attachments carry no bytes: add a route that serves a file from a session's
`uploads/` only after checking the path is inside it (never trust a replayed path). Show
the empty-file and files-only refusals. **Decided:** retire the goal's old attach route
and its per-goal list once the goal composer sends files with the message (message files
currently share `goal/<id>/uploads/`, are re-listed in every later goal prompt, and count
against the attach route's per-goal cap). Paste, drop and the `+` picker;
thumbnails for images, name and size for files, remove, refusal through F2; the attachment
chip with copy-path in operator turns, live and on reload.

**U14 — Sub-agent entry (S), F10 → U14. Decided by the operator.** A sub-agent's own
reasoning, tool calls and replies currently appear live in the calling agent's chat as if
the caller wrote them, and vanish on reload. Instead: show **one sub-agent entry** in the
chat (what it is — e.g. its type/description — and whether it is running or finished),
both live and on reload, and **omit its content** from the caller's chat. The entry carries
a visible note that viewing a sub-agent's content is postponed to V2, and the code carries
a `V2(chat):` comment: proper V2 replays the sub-agent's own transcript (Claude Code keeps
it in a `subagents/` folder) labelled as the sub-agent's.

**A7-Q — The question dock (M+M), U13 → A7-Q. Decided by the operator (2026-11-05).** A7's E3/E4.

- Follow T3: each harness's **native** question mechanism maps onto one pending-question
  contract, whose answerability is `live`, `message` or `not_resumable`.
- **OpenCode 2.2.5: forms.** The 1.x question API is gone; the model's `question` tool _is_ a
  form (`metadata.kind: "question"`, fields `q0…qN`). Use the `form.created`, `form.replied`
  and `form.cancelled` events; `session.form.list` on (re)connect; `session.form.reply` to
  answer; `session.form.cancel` to dismiss. A `FormAlreadySettledError` counts as settled.
  Forms are in memory only, so an OpenCode restart loses them.
- **Claude Code:** `AskUserQuestion`, caught in `canUseTool` and answered as T3 does (`allow`
  with `updatedInput` carrying `answers`). Limits: at most 4 questions and 4 options each, no
  required flag, answers keyed by question text.
- **The dock:** it always uses the full interface with Jump to, even for 1–4 questions. It is
  **dismissible**: dismissing cancels the native request so the agent is told the operator
  declined. A question that is no longer answerable offers to send the answers as an
  ordinary message.
- **Waiting on you:** pending questions drive E1's Needs you group and E6's warning count.
- Step 0 measures each harness live: an interrupt while waiting, a reload, a restart, and a
  dismiss.

**Step 0, measured (2026-11-06; CLI 2.1.310 / SDK 0.3.310 on `claude-haiku-4-5`, OpenCode
2.2.5 on `zai-coding-plan/glm-5.3-flash`; probe `apps/server/src/spike/askUserQuestionProbe.ts`
and bit's own routes).**

- **How `AskUserQuestion` reaches bit under `dontAsk` + the gate.** Without a `canUseTool` the
  CLI does not offer the tool at all (the model's `ToolSearch` found nothing). With one, the
  model calls it, the gate hook answers `allow`, and the CLI still **denies** it ("running in
  don't ask mode") without asking `canUseTool`: a hook's `allow` is not an answer to a tool that
  needs the user. What works: a second, in-process `PreToolUse` hook (SDK `hooks`, matcher
  `AskUserQuestion` only) that waits for the operator and answers `allow` with
  `updatedInput.answers` (by question text, choose-any comma-joined). Hooks run side by side, the
  CLI waits for all of them, and a `deny` wins: with the gate denying, the call is refused with the
  gate's reason after the answer hook returns. So the gate and the mode are unchanged; the
  `canUseTool` registered answers `deny` to anything and is never asked. A 70 s wait was fine
  (the hook's timeout is a day).
- **Claude Code.** _Waiting_: the call parks in the hook; bit lists it from its own map, so a
  reload reads it back `live`. _Answer_: the tool result is "Your questions have been answered:
  …" and the model used the answers. _Dismiss_ (hook `deny` with bit's sentence): the model read
  it as the tool's error and replied "You declined to answer." _Stop_: `interrupt()` aborts the
  hook's signal within ~20 ms; the transcript stores "The user doesn't want to proceed with this
  tool use…" and the interrupt marker; the turn ends `aborted_tools`. The request is gone and the
  session continues: **`message`**. _bit restart_: the CLI dies with bit; the call is replayed as
  "[Tool call interrupted …]", and bit's startup continuation ("[bit] This server restarted …")
  resumes the session, so the question is moved past (offered as `message` only when no
  continuation ran). A session the operator ended, or one a harness forgot: **`not_resumable`**.
- **OpenCode.** _Waiting_: `form.created` arrives on the filtered stream, `session.form.list`
  reads it back `live`. _Answer_: `session.form.reply`; result "User has answered your
  questions: …". _Dismiss_: `session.form.cancel` **with a message** makes the tool fail with
  that message and the model carries on ("You declined…"); without a message the tool dies and
  ends the step. _Stop_: the form is cancelled, the tool fails "Tool execution interrupted",
  "Step interrupted"; a later reply to it is `FormNotFoundError`/settled: **`message`**, and the
  answers sent as an ordinary message were used by the model. _OpenCode shut down_ (bit
  restarting its own `opencode serve`): the form is cancelled, "Interaction cancelled because the
  location shut down". _OpenCode killed_ (SIGKILL): bit's form list fails ("harness
  unreachable"), and the restarted server stores the call as "Tool execution interrupted:
  question". Either way the request is gone: **`message`**; after bit's restart continuation GLM
  re-asked the question by itself, under the new import, `live` again.
- **Found along the way.** OpenCode's `question` tool refuses options without a `description`
  (GLM's first call failed "Invalid arguments"). An OpenCode process killed for good leaves the
  session counted in Needs you until bit restarts (a `V2(chat):` note in
  `run/sessionActivity.ts`).

**Done (2026-11-06), importer chat, both harnesses.** The contract is
`packages/contracts/src/question.ts` (`PendingQuestion` with `answerability`, `LiveQuestion`,
`QuestionAnswers`, `QuestionRefused`, and the one answer check `questionAnswersProblem`, used
by the dock and the server). Drivers map their native request onto `HarnessQuestion`
(`AgentHarness.pendingQuestions`, `answerQuestion`, `dismissQuestion`, and the `question` /
`questionSettled` narration). Claude Code is offered `AskUserQuestion` only for a session
opened with `operatorQuestions` (the importer's), through the answer hook above; OpenCode's
event stream now names only the types its narration reads plus `form.*`, warns at boot on a
server/client version skew, and re-lists forms on every connection. The importer's replay
carries `question` (live from the harness, else what the transcript ends on), answer and
dismiss are `POST …/importer-sessions/:importId/questions/:questionId/answer|dismiss`, and
Needs you comes from the narration bus (`RunNarrations.waiting`). The narrator's end sends a
final `connection` `closed`. The dock is the shell's own (`QuestionDock.svelte`), drawn for
any chat whose session has a `question`; a chat may still pass `dock` to replace it.

Not done in A7-Q: the transcript's row for the question call still reads "Ran 1 command ·
AskUserQuestion" rather than E3's "Asked N questions · waiting on you"; the session chip's
warning dot (E6's "each surface keeps its own local signal") is not drawn.

**Review 1 fixes (2026-11-06).**

- **Plan mode is kept out of a question session.** Registering `canUseTool` offers
  `EnterPlanMode` and `ExitPlanMode` as well as `AskUserQuestion`; plan mode leaves `dontAsk`,
  and every gate-allowed Write and MCP call then reaches the refusing `canUseTool`, with
  `ExitPlanMode` refused the same way. An `operatorQuestions` session therefore passes
  `disallowedTools: ["EnterPlanMode", "ExitPlanMode"]`. Its init tool list then differs from a
  plain session's by `AskUserQuestion` alone (31 → 32 tools, mode `dontAsk`, measured on
  2.1.310 with bit's setting sources). Nothing changes outside those sessions. The answer hook
  also checks `tool_name` itself.
- **A lost harness no longer counts in Needs you.** `lost` clears a session's waiting
  questions; `restored` re-lists what is still pending. A dismissal refused as
  `harness_unreachable` still puts the dock away and says, above the box, that the agent was
  not told. A replay that cannot reach the harness offers no question and its note says why:
  a `message` built from what bit last heard would be sent to a harness that is not there.
- **Decision: Esc in a written answer leaves the box; a second Esc dismisses.** While focus
  is in a free-text answer (the own-words row, or a your-words box) that has words in it, Esc
  only leaves the box, and focus moves to the dock. Esc anywhere else in the dock, or in an
  empty box, dismisses at once, as E3 says. The reason: declining cannot be undone. A live
  question's agent is told the operator declined, so a key pressed to leave a box must not
  throw away what was written there.
- A new question is announced in a visually hidden `role="status"` region, worded by the chat
  (`ChatWords.questionsAsked`: "The importer asks 3 questions").

**Review 2 fixes (2026-11-06).**

- **A question put away while its harness was unreachable is offered again when it is
  back.** A paused `opencode serve` (SIGSTOP) keeps its event socket open, so no `restored`
  ever comes, and nothing re-listed its forms; the form it still waited on then held every
  later message unprocessed. Now a dismissal refused as `harness_unreachable` makes the
  importer ask `pendingQuestions` again in the background: after 1 s, doubling to at most
  15 s between asks, for `QUESTION_RECHECK_MS` (5 minutes), forked into the session's scope
  so the session ending stops it. Still pending, the question is published again as a
  `question` frame, which the page docks, and the "put away" line goes. Settled, a
  `questionSettled` (`withdrawn`) takes it out of Needs you. Measured live: re-docked 0.2 s
  after SIGCONT, answered, and the agent received the answer.
- **The put-away line no longer says "the agent was not told"**, which was not known. It
  says the questions were put away, gives the server's sentence (whether the agent was told
  is not known), and says they are offered again if the harness comes back within 5 minutes;
  after that, reload the page to check.
- **A failed re-list after `restored` no longer empties Needs you.** Needs you no longer
  clears on `restored`. The OpenCode driver re-lists, and narrates `questionSettled`
  (`withdrawn`) only for a question a _successful_ list no longer holds. A failed list says
  nothing.
- **Input methods.** `composing(event)` (`isComposing`, or `keyCode` 229) guards every Enter
  and Esc on a text field in the chat: the dock, the shell's Esc, the composer's
  Enter-to-send, the crumb pickers, the model picker's filter (its arrows too) and the
  dialog layer's Esc. While a conversion is open, Enter accepts the candidate and Esc
  cancels it, and neither does anything else.
- The dock's Esc hint reads "Esc leave the box" while focus is in a written answer with
  words in it.

**A7-S — Sub-agent cards and panel (M), A7-Q → A7-S. Decided by the operator (2026-11-05):
replaces U14's "omit content".** A7's E7/E8.

- **Cards:**
  - running cards show their last tool lines, the current activity, the time and the call
    count;
  - finished cards quote what was returned to the parent;
  - failed cards carry a danger tint, the reason and the raw error;
  - "Open its thread" is disabled until V2, and keeps its `V2(chat):` note.
- **Stop:**
  - a per-card Stop for background sub-agents (`stopTask`);
  - **hidden, with the reason, for a foreground Claude Code sub-agent**, since only the whole
    turn can be stopped;
  - on OpenCode, interrupt the child session, measured first;
  - "Stop all".
- **E8:** a header chip ("N sub-agents · running · failed") opens a 400px reflowing panel
  grouped Running / Failed / Finished, and selecting a row scrolls to its card.

**Step 0, measured (2026-11-06; CLI 2.1.310 / SDK 0.3.310 on `claude-haiku-4-5`, OpenCode
2.2.5 on `zai-coding-plan/glm-5.3-flash`; probes `apps/server/src/spike/subagentProbe.ts`
and `openCodeSubagentProbe.ts`).**

- **Claude Code, live.** An `Agent` call is a task (`task_type: local_agent`, `task_id` = the
  sub-agent's `agentId`): `task_started` (`is_backgrounded`, `tool_use_id`, `prompt`) comes
  ~40 ms after the call. **`task_progress` comes at each of the sub-agent's tool calls** with
  the CLI's phrase for it (`description`: "Running List files in current directory",
  "Reading notes.txt" — a tool's own description, or the CLI's), `usage.tool_uses`,
  `duration_ms` and `last_tool_name`; `summary` only with `agentProgressSummaries` (not
  set). The sub-agent's own `tool_use`/`tool_result`/`text` frames are forwarded with
  `parent_tool_use_id` (`forwardSubagentText`), but none of its `stream_event`s. The end is
  `task_updated` (`status`) then `task_notification` (`completed`/`failed`/`stopped`,
  `summary` = its final text when completed, its description otherwise, `usage`); a
  foreground call's `tool_result` follows ~5 ms later: `[Subagent hand-back] …The report
follows:` the report indented two spaces, then `agentId: <id>` and a `<usage>` block. A
  background call's result is the `Async agent launched … agentId: <id>` placeholder, and the
  CLI opens a turn of its own when it ends. A sub-agent's own Bash over ~3 s becomes a
  `local_bash` task with `owned_by_subagent` and `parent_task_id`.
- **Claude Code, replay.** `getSessionMessages` holds the call, the hand-back or placeholder,
  and a background one's stored `<task-notification>` (`<task-id>`, `<status>` — `killed` for
  stopped —, `<result>`, `<usage><tool_uses>`). `listSubagents` / `getSubagentMessages` read
  `<session>/subagents/agent-<id>.jsonl` (with timestamps); `agent-<id>.meta.json` names the
  `toolUseId` but the SDK does not expose it, so the join is the `agentId:` in the call's
  result or the notification's `<task-id>`, else the sub-agent's first prompt.
- **Claude Code, Stop.** `stopTask(<task id>)` on a **background** sub-agent: `stopped` in
  ~5 ms, its call in flight rejected, and the CLI opens a turn to tell the model.
  `interrupt()` stops a background agent with no turn after it (as F5 measured).
  **`stopTask` on a foreground sub-agent also stops it alone**: its `Agent` call returns an
  error result reading `[Request interrupted by user for tool use]` and the parent's turn
  goes on and replies. (The decision below still hides its Stop: see the `V2(chat):` note at
  `subagentStop`.)
- **Claude Code, failure.** A sub-agent whose tools fail still _finishes_ (it reports the
  error). A failed `Agent` call is one the CLI refuses: `Agent type 'x' not found…`
  (`is_error`, no task, no transcript).
- **OpenCode.** The child session's events come on the **same unfiltered event stream**
  under the child's `sessionID` (bit's per-session filter dropped them). The parent's
  `session.tool.progress` carries `{ sessionID: <child>, status: "running" }` ~30 ms after
  the call (it was not among the subscribed types). The child's `session.tool.*`,
  `reasoning/text.ended` and `execution.*` arrive as for any session. A foreground call ends
  with the parent's `session.tool.success` (`<subagent sessionID=… state="completed">…`) or
  `failed` (`Subagent cancelled (sessionID: …)`, `Unknown agent: x`). **A background child's
  end is not a live `session.synthetic`**: the notice arrives inside
  `session.inbox.enqueued` (not subscribed: it can carry files), so U14's live "finished" for
  an OpenCode background sub-agent never fired; the child's own `session.execution.*` does.
  The replay has the `synthetic` message with its metadata and text.
  `GET /api/session?parentID=` lists children; `GET /api/session/<child>/message` reads one.
- **OpenCode, Stop.** `POST /api/session/<child>/interrupt` answers `interrupted: true` in
  ~10 ms for foreground and background alike: a foreground call fails `Subagent cancelled`
  and the parent's turn goes on; a background child's `cancelled` notice wakes the parent.
  The parent's own interrupt reaches a foreground child (the tool's `onInterrupt`), not a
  background one.

**What a running card shows, and why.** Claude Code: the last three tool lines from the
forwarded frames (each with its result's first line), the CLI's `task_progress` phrase as the
current activity, the CLI's count (or ours when the frames run ahead of it), and its time
from the call. OpenCode: the child's last three tool lines and count from its own events, and
its newest thought's or sentence's first line as the activity (GLM reasons visibly; OpenCode
has no phrase of its own). Both are the harness's words; nothing is computed about results.

**Done (2026-11-06), importer chat, both harnesses.** The contract is
`packages/contracts/src/subagent.ts` (`SubagentView`: call id, tool, type, description, task,
background, status, start/end, calls, last `SUBAGENT_LINES_KEPT` tool lines, activity,
result, failure reason + raw error, `stop` = `own` | `with_turn` | `none`), carried on
`LiveItem.subagent`, live and replayed. Routes `POST …/importer-sessions/:importId/subagents/
:callId/stop` (`SubagentStopped` | `SubagentStopRefused`) and `…/subagents/stop` (Stop all:
the harness's `stopSubagents`, then the turn's Stop, answered as a Stop). Harness methods
`stopSubagent` / `stopSubagents`. The web draws E7's card (`SubagentCard`) through the shell's
`subagent` hook, E8's chip (`SubagentChip`, title bar) and 400px panel (`SubagentPanel`,
`aside`), Stop all, a card's own Stop, and the 560px rail rule.

- **Decision: Stop all is the shell's `ChatSession.stopAll`, drawn in Stop's place**, not
  the adapter leaving out `stop` and drawing a second pill in `controls`: one pill keeps
  Stop's elapsed clock and stopping state, and Stop all is offered while sub-agents run even
  with no turn (an OpenCode background child is no harness "background work"). `controls`
  stays empty.
- **Stop matrix.** Claude Code background: own (`stopTask`). Claude Code foreground:
  hidden, with the reason ("runs inside the importer's turn, and Stop all stops the turn with
  it") — the operator's decision, kept although `stopTask` was measured to stop it alone.
  OpenCode foreground and background: own (child interrupt), once the child is known. Stop
  all: OpenCode interrupts each running child, then the turn's Stop (which cancels inbox
  notices first); Claude Code asks nothing extra (the turn's `interrupt()` stops background
  agents with no turn after it, where `stopTask` each would open one).
- **Decision (orchestrator, review 3): below about 900px of viewport the E8 chip is
  compact** — its icon and the two counts, with the full words in its accessible name and
  title (`SUBAGENT_CHIP_COMPACT_QUERY`). The title bar's session chip is the part that
  gives way after that (its name ellipses), so the right group never pushes the page
  sideways.
- **Decision (orchestrator, review 3): where the chat column would be under 560px beside
  the panel even with the rail hidden, the panel overlays the chat as a drawer** instead of
  reflowing it (`panelOverlays`: the window's width less 400 under 560, so below 960px):
  the same 400px and grouping; Esc or × closes it, and focus returns to the chip; selecting
  a row closes the drawer and scrolls to the card. A drawer needs no room, so the rail is
  not put away for it (and a rail the panel took comes back when a resize makes it one).
- **E3/E6 leftovers of A7-Q, done here:** a run of question-tool calls reads "Asked N
  questions · waiting on you" (waiting while a call has no result), and the session chip
  carries a warning dot while the session waits on the operator.
- **Live (both harnesses, 1440×900 and 1024×768, keyboard included):** running, finished,
  failed and stopped cards live and after a reload; chip counts; the panel's groups; a row
  (Enter) scrolls to and focuses its card; a card's Stop ~0.2 s on both; Stop all ~0.2 s on
  both with no turn left running; at 1024 the rail gives way (column 792 → 624) and comes
  back on close. Shots in `/run/media/hbt/work/a7s-shots/`.
- Not done: the goal, planner and worker chats (a `V2(chat):` note in `ImporterChat.svelte`;
  their servers already narrate the view, but have no per-sub-agent Stop route); the quote is
  plain text, not Markdown (note at the card); a sub-agent's own thread (note at the card and
  at `SubagentState`).
- **Review 1 fix round (2026-11-06, `d412903`..):** ending an OpenCode session interrupts
  every running child first (listed by `parentID`, so children the stream never saw too),
  waits ≤1.5 s for each background child's notice, then empties the inbox and interrupts the
  parent; a sub-agent is live only while its stream runs, and a replay reads a child's `idle`
  marker (interrupted = stopped). A Claude Code replay of a session not held draws a
  still-running sub-agent as stopped with its CLI (the CLI's end kills in-process
  sub-agents, so Claude Code had no end gap). After a card's Stop, Claude Code's Stop all
  arms a 10 s window in which a turn the CLI opens on its own is interrupted as it opens
  (measured: the notification turn opened 25 ms after Stop all and was stopped before any
  reply). A question re-check never publishes for a session no longer held, and the page
  ignores a `question` frame after `closed`. The panel re-applies the 560px rule on resize
  (`ResizeObserver`), Esc on a card closes it, long names have titles, long quotes are cut to
  8 lines with Show all; E3's "waiting on you" needs the question's `answerability` to be
  `live`; a live finished card quotes the hand-back. Test children die with the test run.
- **Review 2 fix round (2026-11-06, `163478a`..):** Claude Code's quell is per stopped
  sub-agent, not a window: a notification turn opens on a bare `system/init` 60–100 ms after
  its task's `task_notification` (measured), so a turn the CLI opens on its own is about the
  background tasks that notified since the last turn opened, and is stopped only when it is
  about stopped sub-agents alone, once each; an operator message disarms it. An OpenCode end
  keeps the ended stream's sub-agents (`endedStreams`), leaves known foreground children to
  the parent's interrupt, stops background ones first, and lists the children once more
  after the parent's interrupt; an aborted `subagent` call reads as stopped. Live: the End
  with a background and a foreground child took 145 ms (was 1.66 s), no stray step. Replays
  after a restart: Claude Code keys a sub-agent's liveness on the current CLI running it
  (`ownedByCli`), OpenCode stops a child whose newest message is an aborted step or that
  `session.active` does not list (unless the session's stream follows it); Stop all counts
  only cards bit can stop; a stopped card with no time reads "stopped with the session", one
  this process's End stopped gets the End's time. An ended import's replay draws its last
  turn's aborted step as "Stopped when you ended this session." Test teardowns and probes
  signal a recorded pid only while its start time matches; killed runs leave no probe
  folders.

- **Review 3 fix round (2026-11-06, `6a2c74c`..):** Claude Code's Stop all arms the quell
  with every background task running as it arms, as well as the card-stopped sub-agents:
  the turn's Stop then stops them, and live their notifications landed before the stopped
  sub-agent's turn opened, so that turn was about both and was not quelled. A task that
  ends other than `stopped` leaves the quell, and one started after the Stop all is never
  armed; the operator-message disarm stays. OpenCode's Stop all takes the End's order:
  foreground children are spared for the parent's interrupt, background ones stopped,
  their notices let in and only those cancelled from the parent's inbox (the operator's
  queued messages stay, as a Stop holds them), then the route's Stop interrupts the parent.
  An ended import's replay claims an aborted step for the End only when it was cut at or
  after the recorded end time (`endedByOperatorAt`), so a Stop all's or a restart's keeps
  its own reading. The two layout rules above (compact chip, drawer). Live: on haiku the
  `r3-mixbg` and `r3-timer` repros are quelled (tasks `[A, C]` and `[A, C, timer]`, no reply),
  and a message before or 0.3 s after Stop all, Send now, a queued message and a timer asked
  for after Stop all are all answered; on GLM, Stop all with a foreground and a background
  child took 218 ms and left one aborted step (the turn's own, holding the foreground call)
  and no notice, a later End kept its reading, and an End that cut a running turn still reads
  as the End's; at 768×1024, 820, 900, 1024×768 and 1440×900 the page never scrolls sideways,
  panel open or closed. Shots in `/run/media/hbt/work/a7sf3-shots/`.

**Review 4 passed; its leftovers are done (2026-11-06).**

- **The drawer is a modal dialog.** `ChatShell`'s `aside.overlay` now has `role="dialog"`,
  `aria-modal="true"` and `aria-labelledby`, and Tab and Shift+Tab wrap inside it, so focus
  no longer walks onto the composer it covers. It is still one element whether drawer or
  column, so a resize does not remount the panel. `inert` was weighed instead and not
  taken: it would leave the question dock under the drawer visible but dead. As a modal,
  the dock stays clickable, and one Esc away from the keyboard.
- **A wheel over the drawer is its own.** `overscroll-behavior: contain`, plus a
  non-passive wheel listener that cancels a wheel no box in the drawer can take. The
  transcript behind stays where it was.
- **Esc closes the drawer from anywhere**: the chip, the composer, the transcript. It does
  not when the key is inside the question dock, when an input method is using it, or when
  a popover (`[aria-haspopup][aria-expanded="true"]`) or another modal is open. It is a
  `window` capture listener, because those popovers listen on `window` themselves. Focus
  stays where it was.
- **The compact chip's breakpoint is pinned.** The DOM stub of `matchMedia` answers from a
  viewport width, so a `(max-width: 699.98px)` mutation fails.
- **Stopped-task notes read their words.** CLI 2.1.310 XML-escapes `&`, `<` and `>` in a
  stored `<task-notification>`'s `<summary>` and `<result>`, and the live frame does not
  (measured, `spike/taskNotificationProbe.ts`). `xmlText` decodes every value read from a
  stored note, in one pass.
- **A `V2(chat):` note on OpenCode's Stop all:** there is no second pass, and a child
  launched in its window of about 260 ms is missed.

Live at 768×1024 and 1440×900 (haiku). Tab and Shift+Tab stayed inside the drawer over 19
presses, and a wheel over it left the transcript at the same scroll offset. Esc from the
chip and from the composer closed the drawer and left focus there. At 1440 the panel is a
column and nothing is trapped. A stopped `sleep 40 && echo "<stopped>"` reads `Task "sleep
40 && echo <stopped>" was stopped…`. Shots in `/run/media/hbt/work/f12-shots/`.

**F12 — Built server cannot open Claude Code sessions (S), last.** Superseded: policy
removed on 2026-11-06. It was fixed first (`635c1fc`): each hook source had been counted two
folders up from `import.meta.dir`, which is right from `src/policy/` but not from the
bundle's `dist/`. So `bun dist/main.js` refused Claude Code (`ENOENT
apps/plugins/claudeCodeGate.ts`) and OpenCode (`apps/plugins/policyHook.ts`) alike, as
`import_ungated`. The fix walked up to the `@bit/server` package. The operator then removed
the gate (see "Policy gate removed" under the decisions), so the built server installs
nothing, and there is no hook source left to find.

The built server was checked live after the removal, as was the dev server. The built
server does not serve the web app. Serve the web build with
`cd apps/web && BIT_SERVER_URL=http://127.0.0.1:<port> bunx vite preview`; its `/api`
proxy is the dev server's (checked: `/api/v1/health` and a deep link both answer). Logs are
in `/run/media/hbt/work/f12-logs/`.

### Chat shell for goal/planner/worker (prep)

**Done (2026-11-06), web only; the full wiring is a later task, not yet scheduled.** The
importer's shell around its thread is now shared, so the goal, planner and worker chats can
mount it. Nothing outside the importer mounts it yet, and the importer looks and behaves as
before: its DOM suites pass unchanged, except that the composer-border test now compiles
`ChatComposer.svelte`, where the box's CSS moved.

**Review 1 fixes (2026-11-06).** The question dock now takes the composer's slot instead of
sitting above it (E3). The sub-agents chip moved from a `Chat` header row to the app's
title bar (E8). The shell gained `aside` for E8's panel and `controls` for E7's "Stop all".
A closed composer is its reason alone. The hidden file input is no longer a Tab stop. U13
review 6's leftovers were folded in: the reconnect notice is cleared when its import ends or
a message opens or resumes it, and `lost` now comes after ~31.5 s (`RESUBSCRIBE_LOST_AFTER` 7).

**What was extracted.**

- `apps/web/src/lib/chatShell.ts` holds the adapter types (`ChatSession`, `ChatComposerSource`
  = `OpenChatComposer | ClosedChatComposer`, `ChatQuestion`, `ChatTurnState`, `ChatWords`,
  `ComposerNotice`, `ComposerSendNow`) and the turn shape `ThreadTurn`. `ImporterTurn` is now an alias of `ThreadTurn`. The module also holds the
  rules the shell needs: `turnFooterText`, `replyText`, `clockLabel`, `composerCanSend` and
  `stopOffered`.
- `components/ChatShell.svelte` wraps `Chat` with `layout="thread"`. It draws the operator's
  bubble, the streaming cursor, the turn footer, Stop with an optional elapsed clock, the
  composer column with the sentences above the box, the drop of files on the panel, and the
  two F2 dialogs (a refused file, a refused Stop). It also sets the attachment loader.
- `components/ChatComposer.svelte` is the box: tray, textarea, `+`, Send now, arrow and
  count. It has three states:
  - **open**;
  - **blocked**: the input is disabled and the placeholder says why (the importer's
    stranded, ended and refused sessions);
  - **closed**: a reason sentence takes the input's place, and there is no `+` and no
    send. A closed source is `{ closed: "…" }` and nothing else; the importer's composer
    is typed `OpenChatComposer`, so the compiler checks it supplies every field.
- `Chat.svelte` has one new optional snippet, `subagent` (one sub-agent row, wrapped in
  `li.subagent-card`, which replaces U14's entry).
- `titleBarChips.svelte.ts` and `TitleBarChipSlot.svelte`: the page (`+page.svelte`)
  provides one holder by context, `TitleBar` draws whatever is placed in it between the
  context meter and the session chip, and a chat places a chip for as long as it is
  mounted.
- `ImporterChat.svelte` is now the importer's adapter. Its own parts are the starters
  (`below`), and the agent chip, model picker and caption (`strip`). The importer also keeps
  the switch notices and every sentence about why a session cannot be continued. Parked
  words, `#confirm`, open and the new-session flow were already in `importerSessions` and
  `TitleBar`.

**How to mount it.** Build a `ChatSession<Subject>`, where `Subject` is `ThreadTurn` or an
extension of it, as getters over the chat's own state. Then render
`<ChatShell session id rootClass footnote>`. Optional parts:

- `separator`, `tail` and `footer` override a turn's bubble, cursor and footer, for example
  for a planner round's status heading.
- `strip` fills the composer strip and `below` goes under the composer.
- `dock` is **A7-Q's question dock**, drawn **in the composer's slot** (E3) while the
  session's `question` is set: the box, open or closed with its reason, is not drawn; the
  dock is, in the same column and width. Stop, the elapsed clock and the sentences above
  the box stay where they were. Esc in the dock calls `question.dismiss()` unless the dock's
  own control kept the key (`preventDefault`); once the adapter clears `question`
  (dismissed, or answered on the server) the box is back and, if focus went with the dock,
  is focused. A dismissed question still waits on the server (E3's "reply in chat
  instead"); the snippet gets the `ChatQuestion` so the dock can offer that too.
- `controls` sits beside Stop: **E7's "Stop all"**. It is drawn whether or not Stop is.
- `chip` is **E8's sub-agents chip**. The shell places it in the app's title bar beside the
  session chip, not in the chat.
- `aside` is **E8's 400px panel**, beside the chat column (`.chat-shell` is a row:
  `.column`, then `aside.aside`), which narrows the column rather than covering it.
- `subagent` is **A7-S's card**, called per folded row.

**The panel at tablet width (decision, 2026-11-06).** E8 has no note for narrow widths.
Measured live with a 400px region in the shell: at 1024 px with the rail showing the chat
column is 392 px (box 328 px). It still works, but the model chip is ellipsed and the
strip's caption drops out. With the rail hidden it is 624 px (box 560 px), and at 1440 px
it is 808 px. So **A7-S hides the rail while the panel is open whenever the column would
otherwise be under 560 px** (1024 px and similar), and gives it back on close. The panel
still reflows the chat, as E8 says, and is never an overlay.

All of the A7 slots are empty today. Leaving a field out means the chat cannot do that
thing:

- no `stop` means no Stop;
- no `composer.sendNow` means no Send now;
- no `composer.files` means no `+`, no paste and no drop;
- no `composer` means a read-only thread (unless a `question` is docked or there is a
  `below`);
- no `question` means the box is drawn;
- `turn.since` set means an elapsed clock beside Stop, and `words.elapsedLead` puts the
  chat's words before it (the planner's "Planning for", a worker's "Running for").

**The adapter each role needs.**

- **Goal chat: rebuilt on the shared shell with a goal adapter** (operator, 2026-11-06),
  on both harnesses, in the importer chat's image with goal-specific changes.
  `GoalAgentChat.svelte` is replaced rather than upgraded, and its current design is not
  kept. The adapter turns the goal conversation's replay and live items into `ThreadTurn`
  groups, the way `buildImporterChat` does for the importer. Its composer is the goal's
  draft and files, with `send` passing `urgency`. `stop` calls `stopGoalTurn`.
- **Planner.** It becomes a page-layout chat (`layout="thread"` through the shell), not
  `PlannerChat`'s panel, with the shell's clock beside Stop in place of its own running
  strip. `groups` has one `ThreadTurn` per round, with `message: null` or the round's
  objective, plus a `separator` override for the round's status. The composer is
  `{ closed: "Steered from the goal chat" }`. `stop` calls `stopRound`, `turn.since` is the
  round's `startedAt`, and `words.elapsedLead` is "Planning for".
- **Worker.** Also a page-layout chat with the shell's clock, in place of `ComposeBox`'s
  strip. One turn whose `message` is the intent's question, from the attempt transcript.
  The composer is `{ closed: "The prompt is the intent's question" }`. `stop` calls
  `stopRun`, `turn.since` is the attempt's start, and `words.elapsedLead` is "Running for".

**What is missing per role on the server and in the web state.** The live frames are not
in this list. `LiveItem`, `LiveUsage`, `LiveTurnEnded` and `LiveConnection` all carry
`attemptId`, `roundId`, `goalId` and `importId` already, and every role has a Stop route.
No route was added, and no contract was changed.

- **Goal** (for the rebuild).
  - Stop and Send now are not wired in the web: `client.ts` has `stopGoalTurn` and sends
    `urgency`, but the app never calls the stop.
  - There is no activity route like `importerActivity`, so nothing tells the page about a
    turn the harness opens itself or about background work.
  - There is no context route like `importerContext`: the meter has only `LiveUsage`, and
    no categories.
  - The server has a switch route (`switchGoalModel`), but `client.ts` does not call it
    and there is no picker: see the `ImporterModelPicker` `V2(chat):` note in
    `ImporterChat.svelte`.
  - Nothing marks queued, taken or carried turns for the goal: `turn.taken` and
    `turn.carried` are read only by `buildImporterChat`.
- **Planner.**
  - The replay source is `goalNarration` (per round, budgeted by `CHAT_ROUNDS_SHOWN`), and
    a mapping from it to `ThreadTurn` groups is needed.
  - There is no activity, context, switch or Send now route. The read-only composer is
    by design.
- **Worker.**
  - The replay source is the attempt `transcript` route (`TranscriptPanel`), plus the live
    feed (`LiveTranscript`), which are two sources to merge into one turn.
  - There is no activity, context or switch route, and no uploads.
- **All roles.** `app.liveConnection` is keyed by `usageScope`, so `connection` comes for
  free. The shell's `loadFile` is `app.loadUploadedFile`, which is per target.

### Chat generalisation (slice 2)

**Plan (2026-11-06), branch `chat-generalisation`.** The prep above made the importer's
_shell_ shared. This slice makes the importer's _conversation_ shared, on the server, in the
contracts and in the web state, so that the goal chat (A9 H2/H2b), a planner stage (H3/H3b)
and a worker attempt (H4b) can be built on it with little new code. Nothing new is mounted:
no goal binding, no goal migration, no goal routes, no planner or worker chat, no A8/A9 page.
The goal chat as it stands (`GoalAgentChat.svelte`, `plan/goalConversation.ts`) is left
alone, since it is to be rebuilt on this. The importer must look and behave exactly as
before.

#### What the boards need from the generic layer

- **H2/H2b, goal Chat tab.** "The same chat used everywhere else": transcript, composer,
  question dock, model picker, context meter. Several sessions per goal, a picker with a
  state dot, newest first, New session (also a `+`), a dormant session that the next message
  reopens with the "earlier context is unavailable" note. Every session is listed in Agent
  sessions under Goal › Chat. The dock's question can carry a **tag** ("Critical action", in
  warning). It is asked through bit's own `ask_operator` tool (the board's tool row says
  `ask_operator · critical · waiting on you`), not the harness's question tool. Needs your
  attention clears when the question is answered.
- **H3/H3b, planner stage.** One fresh session per stage. Its transcript is read-only,
  from replay plus live frames, with a marker at the top saying what the stage was given.
  The closed composer reads "The planner can't be prompted. To redirect it, ask the goal
  agent in Chat." Stop round, and a pulsing state.
- **H4b, worker attempt.** A read-only "Worker transcript" per attempt.
- **H4f / H6.** "The same agent / model selector as the chat composer" (agent chip + Harness
  · Model · Reasoning), outside any chat.

So there are three ways to mount: **interactive multi-session** (importer now, goal later),
**read-only single session** (planner stage, worker attempt), and **the selector alone**.

#### Vocabulary: owner, session, period

The importer already has three identities, and the generic layer names them:

- **Owner**: what the conversation belongs to. For the importer it is the target's
  Auto-load chat. Later it is a goal, a planner stage (round + stage index) or a worker
  attempt. The owner decides the routes, the row table, the credential kind, the prompts and
  the narration subject.
- **Session**: one harness session (`harness_session_id`). It is the picker's row and the
  index's group key. It survives a restart if the harness still holds it.
- **Period**: one _authority period_ on a session, which is one credential, one MCP
  registration and one row. A period's id is what every route, every live frame and every
  web call addresses. The importer's period id is the import id. Every reopen or resume mints
  a new period with a new id and a new row. The old row keeps its `ended_reason`, which is
  never cleared, and `latest_period` (`latest_import_id`) points an old id at the newest one.

In the generic code the period id is called `conversationId`, which matches the
`ConversationStopped`, `ConversationActivity`, `ConversationContext` and
`ConversationModelSwitched` answers that already use that name for the import id.

#### The map

Each importer piece is sorted as **A** (role-agnostic), **B** (role-specific, behind the
binding) or **C** (importer-only). Its generic home is in the last column.

| Piece                                                                                                                                   | What it is                                                                                | Class                              | Home                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Server**                                                                                                                              |                                                                                           |                                    |                                                                                                         |
| `harness/liveAgentSessions.ts`                                                                                                          | registry, open permit, acquire order, deliver, interrupt, status, switch                  | A, already                         | unchanged                                                                                               |
| `harness/{questions,turnStop,modelSwitch,sessionReopen}.ts`                                                                             | helpers                                                                                   | A, already                         | unchanged                                                                                               |
| `ScopeImporter` held steers (`steers`, taken, `deliveries`)                                                                             | queued messages that are not yet in the transcript, take marks                            | A                                  | `conversation/conversations.ts`                                                                         |
| settle loop (`settleTurn`)                                                                                                              | waits for idle and drops held steers; the importer's report and progress run on top of it | A + B hook                         | core loop, `onIdle` hook                                                                                |
| `inFlight`, `successors`, `reopening`, `holdingNow`, `newerRun`                                                                         | following a period to the one that holds the session now                                  | A                                  | core                                                                                                    |
| `send` (fast path, wait on an open, follow the newest period, join, reopen under the old id's permit)                                   | turn delivery                                                                             | A, with the B reopen plan          | core `send`, binding `reopen`                                                                           |
| `narrate` (taken marks, `connection closed` frame)                                                                                      | narration                                                                                 | A, B subject                       | core, binding `subject`                                                                                 |
| `stopTurn`, `stopAll`, `stopSubagent`                                                                                                   | turn control                                                                              | A                                  | core                                                                                                    |
| `answerQuestion`, `dismissQuestion`, put-away, recheck, `questionNow`                                                                   | the pending question                                                                      | A                                  | core                                                                                                    |
| `activity`, `context`                                                                                                                   | the poll and the meter                                                                    | A, plus the B `alsoRunning` hook   | core                                                                                                    |
| `switchFrom`/`switchOne`                                                                                                                | model switch under the reopen permit                                                      | A, B row write                     | core, binding `rows.recordModel`                                                                        |
| `stop` (operator end)                                                                                                                   | end the period                                                                            | A, plus B progress                 | core `end`, importer's `stop` wraps it                                                                  |
| `import_sessions` row reads and writes                                                                                                  | the index                                                                                 | B                                  | binding `rows`                                                                                          |
| importer credential and endpoint (`IMPORT_SESSION_ROLE`)                                                                                | authority                                                                                 | B                                  | binding `role`                                                                                          |
| prompts (opening, resume, follow-up), agent pinning                                                                                     | framing                                                                                   | B                                  | binding `meta` + `reopen`                                                                               |
| `ScopeImportProgress`, pages (`widenPages`, `operatorPages`), closing report, `start` from links                                        | the import's own work                                                                     | C                                  | stays in `import/`                                                                                      |
| `importerConversation`, `importerReopenFor`                                                                                             | replay reader, reopen decision                                                            | B (generic shape, importer paths)  | stay in `import/`; the core is handed their answer                                                      |
| route handlers (12)                                                                                                                     | thin: target check, then delegate                                                         | B                                  | stay per role (see Decisions)                                                                           |
| **Contracts**                                                                                                                           |                                                                                           |                                    |                                                                                                         |
| `ConversationStopped`, `ConversationActivity`, `ConversationContext`, `ConversationModel*`, `Question*`, `PendingQuestion`, `Subagent*` | answers                                                                                   | A, already                         | unchanged                                                                                               |
| `ImporterMessageDraft`, `ImporterQueuedMessage`, `ImporterConversationStart`, `ImporterConversationSource`, `ImporterContinuation`      | conversation shapes                                                                       | A, named importer                  | `conversation.ts` as `Conversation*`, importer names kept as aliases                                    |
| `ImporterTurnAccepted`, `ImporterConversationView`, `ImporterSessionView`                                                               | answers                                                                                   | A fields + B id + C (pages, tally) | generic field sets in `conversation.ts`, importer schemas spread them                                   |
| `ImporterConversationRefused`, `ScopeImportNotFound`, `ImporterContinuationRefusal`                                                     | refusals                                                                                  | B                                  | stay importer's; the goal has its own                                                                   |
| **Web**                                                                                                                                 |                                                                                           |                                    |                                                                                                         |
| `ImporterSessions` (`importerSessions.svelte.ts`)                                                                                       | the multi-session state machine                                                           | A                                  | `conversationSessions.svelte.ts`, `ConversationSessions`                                                |
| its starters, agent registry and pick, mock scenarios, stand-in reply                                                                   |                                                                                           | C                                  | `importerSessions.svelte.ts`, `ImporterSessions extends ConversationSessions`                           |
| `ImporterServer` + `#importerServer` in `app.svelte.ts`                                                                                 | the way to the server                                                                     | A shape, B calls                   | `ConversationServer` (generic) built by `conversationServer.ts` from a per-role `ConversationEndpoints` |
| `importerChat.ts` (`importerFeed`, `buildImporterChat`, history, standing, queued/taken/carried, send-now words, notices)               | merging replay and live, turns                                                            | A                                  | `conversationChat.ts` (`conversationFeed`, `buildConversationChat`)                                     |
| tally line, `lastSessionSentence`, `indexedSession` from `ImporterSessionView`                                                          |                                                                                           | C/B                                | stay in `importerChat.ts`                                                                               |
| `importerParked.ts`                                                                                                                     | words that did not land                                                                   | A, keyed by owner                  | `conversationParked.ts`, key by owner                                                                   |
| `importerModelMemory.ts`                                                                                                                | the last model picked                                                                     | A, keyed by role                   | `modelMemory.ts`, key by role                                                                           |
| `questionDock.ts`, `QuestionDock.svelte`, `subagents.ts`, `SubagentCard/Panel.svelte`, `chatShell.ts`, `ChatShell.svelte`               |                                                                                           | A, already                         | unchanged                                                                                               |
| the `ChatSession` adapter inside `ImporterChat.svelte`                                                                                  | state → shell                                                                             | A                                  | `conversationChatSession.ts`, `chatSessionOf(state, words)`                                             |
| `ImporterModelPicker.svelte`                                                                                                            | selector                                                                                  | A                                  | `ModelPicker.svelte`, mountable alone                                                                   |
| TitleBar crumb + picker list                                                                                                            | session picker                                                                            | A with B labels                    | `SessionPicker.svelte` (crumb + list over a `ConversationSessions`)                                     |
| live frame dispatch in `app.svelte.ts` (`noteTaken`, `noteActivity`, `noteConnection`, `noteQuestion`, `noteUsage`)                     | routing                                                                                   | A, B key                           | each mounted `ConversationSessions` routes by its binding's `routeOf(frame)`                            |

#### Target shape

**Server: `apps/server/src/conversation/conversations.ts`** (a real feature now, so the
folder is warranted). `makeConversations<Meta, Row>(deps, binding)` is called inside a role's
layer, as `makeLiveAgentSessions` is, and returns that role's conversation core:

- `open(plan)` mints a period, records its row, forks its first turn, and answers once the
  opening is known (or answers at once, for the create-target path).
- `send({ targetId, conversationId, text, urgency, uploads })` is the importer's `send`
  algorithm unchanged.
- `heldMessages(id)` and `question(id, held, fromTranscript)` are what a replay adds to the
  binding's transcript reading.
- `stopTurn`, `stopAll`, `stopSubagent`, `answerQuestion`, `dismissQuestion`, `activity`,
  `context`, `switchModel`, `end`, `holds` and `heldSteers` complete the set.

The binding (`ConversationBinding<Meta, Row>`) is:

- `role`: `LiveSessionRole` minus `afterClose`, which the core adds.
- `subject(id)`: the narration subject, and the frame's subject ids for a question.
- `rows`: `read(targetId, id)`, `record`, `confirm`, `markEnded` and `recordModel`, where the
  row is `ConversationRow` (target, harness session, instance, model, options, ended reason,
  agent id, latest period). Plain writes only, never around a harness call.
- `notFound(targetId, id, purpose)`: the role's 404.
- `words`: how a period is named in a sentence ("this session"), and how the agent is named
  in a refusal ("the importer").
- `reopen(row, input)`: the role's successor plan, for a period this process does not hold.
  For the importer that is the agent check, carried pages, `importerReopenFor`, and the
  resume/fresh notes.
- `followUp(meta, text)`: how a later message is framed.
- `hooks`: `delivered`, which may add fields to the accepted answer (the importer widens its
  pages and resumes its progress); `idle`, the importer's report and settle; `alsoRunning`,
  the importer's progress view.

`ScopeImporter` keeps its exact service interface and becomes a binding plus its own work
(progress, pages, report, `start` from links), so `scopeImporter.test.ts` runs unchanged as
the importer's proof. The routes stay where they are.

**Contracts: `packages/contracts/src/conversation.ts`.**

- `ConversationMessageDraft` and `CONVERSATION_MESSAGE_MAX_CHARS`.
- `ConversationStart`, `ConversationSource`, `ConversationContinuation` and
  `ConversationQueuedMessage`.
- `conversationTurnAcceptedFields` and `conversationViewFields` (each without the period
  id, which a role names itself), and `conversationSessionFields`.
- The `Importer*` names stay, as aliases of these or as schemas that spread the field sets,
  so nothing on the wire changes.
- `PendingQuestion.tag`, optional (`"critical"`): see Decisions.

**Web.**

- `conversationSessions.svelte.ts` holds `ConversationSessions<S extends ConversationSession>`
  with a `ConversationBinding` (`routeOf(frame)`, `emptySession(now, id?)`, words) and a
  `ConversationServer`. A feature the binding or server leaves out is a feature the chat
  does not have: no `context` means no meter, no `switchModel` means no picker, no
  `stopSubagent` means no card Stop, and no `answerQuestion` means no dock.
- `conversationChat.ts` holds the turn building and the replay/live merge, keyed by period
  id (`conversationId` on the session).
- `conversationServer.ts` holds `conversationServer(app hooks, endpoints)`: the answer mapping
  that `#importerServer` does today (sign-out on expiry, refusal text, unanswered, forgetting
  a `lost` notice on open/resume/end, the turn watch). A role supplies only its
  `ConversationEndpoints`: thin calls to `client.ts`.
- `conversationChatSession.ts` holds `chatSessionOf(state, words)`, which builds the
  `ChatSession` the shell takes from a `ConversationSessions`. `ImporterChat.svelte` uses it.
- `readOnlyConversation.ts` holds `readOnlyChat({ replay, live, routeOf, closed })`: one
  session's turns built from a replay plus live frames, with a closed composer. It is the
  planner stage's and worker attempt's mount.
- `ModelPicker.svelte` is the extracted picker (Harness · Model · Reasoning), with its state
  passed in, mountable outside a chat. `SessionPicker.svelte` is the extracted crumb picker.

#### The harness mechanics, and how each is generic

- **Session identity.** The core keys everything by period id, and the binding owns the row.
  A reopen mints a new period through `open` with `predecessor` set. `successors` and
  `latest period` follow an old id forward, exactly as for imports today. The owner is a
  parameter: the binding's `subject`, `rows` and `role`. Nothing in the core says "import".
- **Live frames.** The web routes a frame to a session by `binding.routeOf(frame)`. For the
  importer that is `frame.importId`, which is the period id. Replay/live merging
  (`conversationFeed`) takes the period id and the floors, as `importerFeed` did. The
  `lost` notice is keyed by `usageScope` (`import:<id>`), which the binding names as
  `connectionKey`. It is cleared on `closed` (the app's frame dispatch), on an `opened`/
  `resumed` answer and an ended replay (inside `conversationServer`, so every role gets the
  same rule), and on an ended index row. That last one stays in the owner's list read in
  `app.svelte.ts` (`loadImporterSessions`): it forgets on any `endedReason`, and the generic
  session carries only the operator's end (`ended`), so moving it would need a new session
  field. A goal's list read does the same in one loop, through its binding's key.
- **Turn control.** `urgency` (Send now or queued), taken/carried marks, Stop, Stop all,
  sub-agent Stop, activity for turns the harness opens itself, a lost reply (`unanswered`,
  parked words, the confirm loop) and a refused open (a refusal that keeps the words) are
  all in `ConversationSessions` and in the core's `send`, unchanged.
- **Pending questions.** There is one contract (`PendingQuestion`, answerability
  `live`/`message`/`not_resumable`), with answer vs dismiss and put-away/recheck in the core.
  `tag` is added as a field only.
- **Context meter, model switch.** Optional on `ConversationServer` (`context`,
  `switchModel`) and in the core (a role whose harness session has no meter simply does not
  route `context`). Leaving one out removes the meter or the picker.

#### Decisions

1. **Routes stay per role, as thin wrappers over the core.** No generic
   `/conversations/:owner/...` URL. _Why:_ `HttpApi` endpoints are static and typed. A
   `:owner` parameter would turn every handler into a switch, every error into the union of
   every role's not-found error, and the open payload into one shape for roles that differ
   (the importer has an agent chip and a model pick; a goal's session opens on the goal's
   pinned harness). The owner check also differs per role (import row vs goal row vs
   attempt row). The handlers are already five lines each. _Rejected:_ generic URLs. They
   would save one block of endpoint declarations per role and cost typed errors, plus a
   client and test rename for no behaviour. _Cost:_ a goal adds about 12 endpoint
   declarations and 12 five-line handlers. The shared schemas (`ConversationMessageDraft`,
   `ConversationStopped`, …) mean those are declarations, not new shapes.
2. **The core is a factory per role (`makeConversations`), not a service.** This follows
   `makeLiveAgentSessions`, for its reasons: ids are unique only within a role, and a role's
   sessions close with its own layer. _Rejected:_ one process-wide service keyed by
   `(role, id)`.
3. **`ScopeImporter`'s interface is unchanged.** Its tests are the proof that the importer
   behaves as before, and its callers (`createTarget`, the routes, the toolkit's `holds`) do
   not move. _Rejected:_ replacing it with the core plus free functions, which would rewrite
   5,000 lines of tests for a rename.
4. **Contract shapes are generic field sets that importer schemas spread; the importer
   names stay.** _Why:_ nothing on the wire changes, and a goal's schema is
   `{ goalId, conversationId, ...conversationTurnAcceptedFields }`. _Rejected:_ renaming
   `importId` to `conversationId` on the importer's wire shapes. It is allowed, since nothing
   is published, but it churns every server test for no gain, since the importer's period id
   _is_ an import id.
5. **The web session's period id is renamed `importId` → `conversationId`.** _Why:_ the
   generic session type is shared, and a goal session's period is not an import. The rename
   is forced on web tests that build sessions. Frame fixtures keep `importId`, which is the
   wire's. _Rejected:_ keeping `importId` on the generic type with a comment.
6. **`ImporterSessions extends ConversationSessions`.** The starters, agent registry, mock
   scenarios and stand-in reply are importer-only and stay in the subclass. The subclass
   uses only the base's public API. _Rejected:_ composition with forwarding getters, which
   would be ~60 forwarding members that `TitleBar` and `ImporterChat` read today.
7. **The question tag is a contract field with no behaviour.** `PendingQuestion.tag` is an
   optional `"critical"` that the dock adapter passes through and nothing sets or draws. The
   A9 implementer draws it (warning) and sets it from `ask_operator`. _Rejected:_ drawing it
   now, which has no producer and no reviewed design for its placement in the dock.
8. **The read-only mount is a function, not a mode of `ConversationSessions`.** A planner
   stage or worker attempt has one session, no composer, no picker and no parked words. The
   state machine would be ~90% dead weight there. `readOnlyChat` reuses `conversationFeed`
   and `buildConversationChat`, which is where replay/live merging lives.

#### Seams the boards need, and what this slice does about them

- **A frame's period on a multi-session owner.** Frames name `goalId`, `roundId` or
  `attemptId`, not a session. A goal with several sessions (H2b), or a round with several
  stages (H3), cannot route a frame to one of them by those alone.
  _Recommendation:_ the goal binding publishes under a per-period subject and the frame
  carries an optional `conversationId` (and a stage index for a round).
  Not added now: nothing would set it. `routeOf` is **not** the only place such a field
  lands. Each of these reads a frame's ids and must learn it:
  - `routeOf` on the web binding (`conversationSessions.svelte.ts`), and the read-only
    mount's `routeOf` (`readOnlyConversation.ts`): which session's thread a frame is in;
  - `usageScope` (`chat.ts`): the key the app keeps `lost`/`reconnecting` notices
    (`liveConnection`) and model calls (`liveUsage`, the context meter's live figure) under.
    Today it is `goal:<goalId>`, one per goal, so two sessions of a goal share one notice;
  - the binding's `connectionKey`, which must stay equal to `usageScope` of that owner's
    frames: `#forgetConnection` in `app.svelte.ts` forgets by it, and the chat's
    connection note reads by it (a test checks both owners);
  - the app's frame dispatch (`App` in `app.svelte.ts`): `noteTaken`, `noteActivity`,
    `noteConnection`, `noteQuestion` and `noteUsage` go to `this.importer` only. A goal's
    `ConversationSessions` has to be called there as well.
- **Needs your attention clears on answer.** The server's `waiting` set is per narration
  subject. It already clears on `questionSettled`. A goal binding publishing under the goal
  subject gets it.
- **"Earlier context is unavailable" after a restart.** This is the core's `fresh` reopen
  note, worded by the binding.

#### What the goal binding will need (not built here)

- **A periods table keyed by period, not goal**: `goal_conversation_periods (period_id PK,
goal_id, target_id, harness_session_id, harness_instance_id, model, model_options,
agent_id, opened_at, session_created_at, ended_at, ended_reason)`, the same columns and
  `ended_reason` check as `import_sessions`, with `(goal_id, opened_at)` and
  `(target_id, harness_session_id)` indexes.
- **Retiring `goal_sessions` by a forward migration**:
  1. Create the table.
  2. `INSERT … SELECT` each `goal_sessions` row as one period, minting `period_id` from the
     goal id (`'gper_' || goal_id`), with `session_created_at = opened_at` and
     `ended_reason = NULL`.
  3. Switch the store's readers.
  4. A later forward migration drops `goal_sessions` once nothing reads it.
     Never edit `0001`.
- **Routes** (thin wrappers, decision 1), under `/targets/:targetId/goals/:goalId/sessions`:
  list `GET`, open `POST`, and per period `/:conversationId/{messages GET|POST, stop,
subagents/stop, subagents/:callId/stop, questions/:questionId/answer,
questions/:questionId/dismiss, activity, context, model}`.
- **A per-period grant.** The core mints and revokes through `ConversationRole`, which gets
  the owner id and the period id (`ConversationPeriod`) and must revoke **by period only**:
  the core's operator end and the registry's belt-and-braces check both call
  `revokePeriod`. Today's goal grant (`{ _tag: "goal", targetId, goalId }`) names only the
  goal, and `revokeGoal` (`mcp/credentials.ts`) revokes every grant of the goal, so ending
  one goal session would take the authority of all of them. The goal binding needs a grant
  carrying the goal id and the period id, with a revoke by period beside it. `revokeGoal`
  stays for ending the goal. Not added here: nothing would mint it.
- **Binding**: the goal credential and endpoint, `ownerOf` (the goal id), `subject` (see the
  seam above), rows on the new table, `reopen` from the goal's pinned agent, and prompts from
  `plan/goalPrompt.ts`.
- **Web**: `ConversationEndpoints` for those routes (~60 lines), `routeOf`, an
  `emptySession`, and `ChatShell` through `chatSessionOf`.
- **Agent sessions**: the index union (`http/agentSessions.ts`) reads the new table under
  Goal › Chat.

#### Proofs without another chat

- **Server**: `conversation/conversations.test.ts` with a test-only binding (owner kind
  `probe`, its rows in memory, a stub harness). It lists periods, opens, sends (live,
  queued, Send now), follows a reopen to a successor, stops, stops all, answers and
  dismisses a question, merges held steers into a replay, and publishes `connection closed`.
- **Web**: `test/conversationSessions.test.ts` with a test-only binding routed by `goalId`
  (a non-importer owner). It covers listing, open, send, stop, question, live merge, and
  `lost`/its clearing.
- **Read-only**: `test/readOnlyConversation.test.ts` builds a worker-attempt-shaped session
  from a replay plus live frames routed by `attemptId`, with the closed composer.

#### Done (2026-11-06)

**Status.** Everything in the target shape is built except the session picker extraction
(see "Changed from the plan"). The importer behaves as before: its server suite
(`scopeImporter.test.ts`, 123 tests) and every importer DOM suite pass unchanged. Test files
changed only for a forced rename: import paths of moved modules, and
`session.importId` → `session.conversationId`.

**What moved where.**

- **Contracts.** `packages/contracts/src/conversation.ts` holds:
  - `ConversationMessageDraft` and `CONVERSATION_MESSAGE_MAX_CHARS`;
  - `ConversationStart`, `ConversationSource`, `ConversationContinuation`,
    `ConversationQueuedMessage` and `ConversationEndReason`;
  - the field sets `conversationTurnAcceptedFields`, `conversationViewFields` and
    `conversationSessionFields`.

  `scopeImport.ts` spreads these into the importer's schemas and keeps the `Importer*` names,
  so the wire is unchanged. `PendingQuestion.tag` (`"critical"`, optional) is added as a field
  only.

- **Server.** `apps/server/src/conversation/conversations.ts` (`makeConversations` and
  `ConversationBinding`) holds everything the map marked A:
  - the opening in flight, successor links and the newest-period follow, and the reopen
    permit;
  - held steers and take marks, the settle loop, and the narrator with its closed frame;
  - Stop, Stop all and sub-agent Stop;
  - the question: answer, dismiss, put-away and recheck;
  - activity, context, the model switch, and the operator's end.

  `ScopeImporter` keeps its interface and is now the importer binding (rows on
  `import_sessions`, the importer credential and endpoint, the prompts, the words) plus its
  own work: progress, pages, the closing report, `start` from links, and the reopen plan. The
  routes did not change.

- **Web.**
  - `conversationSessions.svelte.ts` (`ConversationSessions<S>`, `ConversationBinding`,
    `ConversationServer`) is the multi-session state machine. `importerSessions.svelte.ts`
    (`ImporterSessions extends ConversationSessions`) keeps the starters, scenarios and
    stand-in reply. The optional server abilities (`stopAll`, `stopSubagent`,
    `answerQuestion`/`dismissQuestion`, `switchModel`, `context`) are guarded, so leaving one
    out removes it.
  - `conversationChat.ts` holds the turn builder, the replay/live merge (`conversationFeed`,
    routed by the binding's `routeOf`), history and standing, labels and the notes (worded
    by an agent noun). `importerChat.ts` keeps the tally, the pages notice, the Scope/Estate
    sentences, `indexedSession`, `importerTurnAccepted`, and the importer's bindings of the
    notes and the builder.
  - `conversationServer.ts` (`conversationServer(appHooks, endpoints)`) turns an owner's
    `ConversationEndpoints` into a `ConversationServer`. That covers sign-out, refusal words,
    `unanswered`, forgetting a `lost` notice on open/resume/ended replay, and the turn watch.
    `app.svelte.ts` now passes `#importerEndpoints` and nothing else.
  - `conversationChatSession.ts` (`chatSessionOf`) builds the shell's `ChatSession`: the
    blockers, the sentences above the box, Stop, Stop all and the dock.
    `ImporterChat.svelte` supplies the importer's `ConversationChatWords`, its no-model
    blocker, its connection key and its stoppable sub-agent count.
  - `readOnlyConversation.ts` (`readOnlyGroups`, `readOnlyChat`) is the read-only mount.
  - `ModelChip.svelte` and `ModelSelector.svelte` are the selector, controlled by props;
    `ImporterModelPicker.svelte` draws its three branches with them.
  - `conversationParked.ts` and `modelMemory.ts` (moved from `importer*`) are keyed by owner.
    The importer's owner key is its target id, so stored keys are unchanged.
- **One behaviour fix that fell out.** A history read released its in-flight mark in a
  `finally` one microtask before installing the answer. A list arriving in that gap read the
  replay a second time (two importer DOM tests caught it once timing shifted). The mark is
  now released in the same step as the install.

**Proofs.**

- **Server:** `conversation/conversations.test.ts`, a probe owner on goal credentials and the
  goal subject, 6 tests (13 after review 1).
- **Web:**
  - `test/dom/conversationSessions.test.ts`, a goal-shaped owner routed by `goalId`, 7 tests
    (20 after review 1);
  - `test/readOnlyConversation.test.ts`, a worker attempt from a replay plus live frames, 3
    tests;
  - `test/dom/modelSelector.test.ts`, the selector mounted alone, 1 test.

**Changed from the plan.**

- **No session picker component.** The crumb picker stays in `TitleBar`. A9 H2b puts the
  goal's picker above the transcript, not in the title bar, and the crumb's CSS is shared
  with the bar's other crumbs. Everything it reads is already generic:
  - from the state: `listed`, `open`, `start`, `pickerOpen`, `parked`, `question`, `current`;
  - from `conversationChat.ts`: `sessionLabel`, `sessionHover` and `sessionWhen`.

  The importer's only own part is the row's second line (`tallyLine`). A goal's picker is
  new markup over the same calls.

- **No contract endpoint factory.** Routes stay per role as planned (decision 1). The shared
  schemas are what a goal reuses.

**How each role mounts it.**

- **Goal chat (interactive, many sessions).**
  - _Server:_ a `goal_conversation_periods` table and its store (see "What the goal binding
    will need"), then `makeConversations` inside the goal layer with:
    - a binding: the goal credential and `goalMcp`, a per-period subject, `rows` on the new
      table, `reopen` from the goal's pinned agent and `plan/goalPrompt.ts`, and words;
    - its hooks: no progress, so `resumed` answers `true` and `idle` answers `"settled"`.

    Then thin routes beside the importer's.

  - _Web:_
    - `ConversationEndpoints` over the new client calls (about 60 lines, as
      `#importerEndpoints`), and `conversationServer(appHooks, endpoints)`;
    - `new ConversationSessions(GOAL_BINDING, …)`, with `routeOf` reading the goal's period
      off the frame (see the seam above);
    - `chatSessionOf` with the goal's words, then `<ChatShell session={built.chat}>`;
    - the dock, cards, chip and panel as `ImporterChat.svelte` passes them, and
      `ModelSelector` in the strip.
- **Planner stage (read-only).** Hold the stage's replay and its floor (taken with
  `#activityHighWater()` before the request leaves) in page state. Then
  `readOnlyChat({ groups: () => readOnlyGroups({ replay, live: app.liveItems, conversationId: <stage period>, routeOf: <stage route>, working, agent: "planner" }), closed: "The planner can't be prompted. To redirect it, ask the goal agent in Chat.", marker: () => <what the stage was given>, stop: stopRound, … })`.
  Read the replay again on `restored` and when the stage settles, as
  `ConversationSessions.#rereadSettled` does.
- **Worker attempt (read-only).** The same, with `conversationId` the attempt id,
  `routeOf: (item) => item.attemptId`, the attempt transcript route as the replay (mapped to
  `ConversationReplayView`), and `closed: "The prompt is the intent's question."`.
- **Selector outside a chat (A9 H4f, H6).** `<ModelSelector instances active model modelView descriptors selections dropped harness bind:open bind:query onPickInstance onPickModel onPickOption subject="A worker">`,
  with the pick held in the dialog's own state (`withModelOptionPicked`,
  `modelOptionDescriptors` and `explicitModelOptionSelections` as `App` uses them). An agent
  chip beside it is `AgentChip.svelte` as it stands.

**Gates (2026-11-06, `--force`, memory-capped).**

| Gate             | Result                                           |
| ---------------- | ------------------------------------------------ |
| typecheck        | 3/3 tasks                                        |
| test, server     | 2022 pass                                        |
| test, web unit   | 754 pass                                         |
| test, web DOM    | 622 pass                                         |
| test:persistence | 1192 pass                                        |
| build            | 3/3 tasks                                        |
| lint             | clean                                            |
| format:check     | only `sprint-roadmap.html`, which already failed |

`lint:oxlint` against main is the same set: the findings moved with their code
(`scopeImporter.ts` → `conversations.ts`, `importer*` → `conversation*`), and nothing is new.

**Live check (2026-11-06).** Run at 1024 and 1440 px over CDP, covering the steps in the
brief: new session, reply, Send now, Stop, the picker (new session and back), reload replay
and the model switch.

- **Claude Code, `claude-haiku-4-5`:**
  - every step worked;
  - Send now cut a list mid-item and "OK" came back;
  - Stop settled in 1.5 s, and the interrupt marker is the same live and after a reload;
  - the switch to `claude-sonnet-4-5` said "Now on …" and the next reply named Sonnet 4.5.
- **OpenCode, `zai-coding-plan/glm-5.3-flash`:**
  - every step worked; Send now answered "OK" after the message being written ended, as
    worded;
  - the switch to `zai-coding-plan/glm-5.3` took.
  - Odd: Stop landed while GLM was still thinking, and the next message's turn first wrote
    the essay the Stop had cut (67 s), then answered. The stopped request stays in OpenCode's
    history unanswered and the model takes it up. That is the harness and model, not this
    slice: the Stop and send paths are the same code as before.

**What remains.**

- The goal binding itself: table, migration, routes, binding, web endpoints and the page.
- A period id on live frames for owners with several sessions, or several stages per round
  (the seam above).
- `PendingQuestion.tag`: drawing it in the dock and setting it from `ask_operator`.
- The `#rereadHistory` path still releases its mark in a `finally`, as the first read did.
  No test shows a double read there, since it is only reached once a replay is installed.

#### Review 1 fixes (2026-11-06)

Each fix's guarding test was checked by mutating the code it guards once (it then failed)
and restoring the file from a copy.

- **An ability left out is a control not drawn.** `ConversationSessions.abilities` (read off
  the server when it is installed; everything for the state picker's prototype, which has
  none) decides what is drawn. No `stopAll`: no Stop all pill, and `stop(true)` asks nothing
  rather than falling back to Stop. No `answerQuestion`: no dock (`question` is undefined);
  the question is only the transcript's tool row. No `dismissQuestion`: the dock has no
  dismiss control and Esc does not dismiss (`ChatQuestion.dismiss` is optional). A question
  that could neither be sent nor dismissed (`not_resumable`, or `message` where no message
  goes) is not docked, since it would hold the box for good. `stopSubagent` is in the
  record too, for the page that draws cards. The importer is unchanged.
- **Credentials by period.** The core's role is now `ConversationRole`: `issue` and
  `revokePeriod` take a `ConversationPeriod` (owner id, period id, target), and the binding
  names the owner with `ownerOf`. The registry hands its `issue` and `revokeStray` the open's
  meta so the core can. The importer's owner is its target, and it revokes by import id, so
  it behaves as before. The probe mints a goal grant under an owner id that is no period's
  and revokes by the period's own token. A test ends one of two periods of the same owner
  and finds the other's credential valid. The goal's need is under "What the goal binding
  will need".
- **Words.** The turn builder's "has not answered yet" and "wrote nothing in reply" take the
  owner's agent noun (the importer's text is byte-identical). The "this import already had a
  session open" sentence and the two activity/context log lines read as on `main` again,
  through the binding's `period`/`aPeriod` nouns. `Conversations.turning`/`turnOf` (no
  callers) are gone.
- **Routing seams.** The web binding names `connectionKey` (equal to `usageScope` of its
  frames, which a test pins for both owners), and `#forgetConnection`, the chat's connection
  note and the title bar's meter go through it. The ended-row clearing stays in the list read
  (see "The harness mechanics"), and the seams list names every place a period id on frames
  lands.
- **Proofs added.** Server, through the probe: a queued send; held steers dropped at idle; a
  message waiting on an open in flight; an old id followed by its row's latest period; a
  Stop and activity read reaching an unconfirmed successor (`holdingNow`'s successor walk,
  which no test guarded, here or on `main`); Stop and Stop all on a busy period. Web, through
  the goal-shaped owner: a refused open, an unanswered one, parked words, the queued/taken
  marks and a carry, a sub-agent's Stop, `closed`, the turn notes' agent noun, and the dock
  and Stop all ability cases, drawn by the real `ChatShell` (`fixtures/ProbeChat.svelte`).
  The read-only dedupe case now has its duplicate above the floor, and the selector's
  harness pick is asserted unconditionally.

**Gates (review 1 fixes, `--force`, memory-capped).** typecheck 3/3; test: server 2029, web
unit 754, web DOM 635, all passing; test:persistence 1199; build 3/3; lint clean;
format:check only `sprint-roadmap.html`. `lint:oxlint`: 787 problems on both, the same
rule/message multiset as `main` (findings moved with their files).

**Live (review 1 fixes, 1024 px over CDP).**

- **Claude Code, `claude-haiku-4-5`:**
  - the dock came up with its dismiss control and "Esc reply in chat instead";
  - "Send 1 answer" took it away in 0.16 s, and the reply named Red;
  - a second question went on a real Esc in 0.15 s, with focus back in the box, and the
    agent said the operator had dismissed it;
  - with a background sub-agent running, the pill read "Stop all" (title "Stop the
    importer's sub-agents, then its turn") in Stop's place; it settled in 0.46 s, the card
    read "stopped", and no turn opened after it.
- **OpenCode, `zai-coding-plan/glm-5.3-flash`:**
  - the dock, its answer (0.16 s) and an Esc dismissal (0.15 s) worked as on Claude Code;
  - Stop of a long answer settled in 0.15 s with the usual sentence.
  - After one of three Esc dismissals, focus was on a button rather than the box. The other
    two put it in the box. The focus-return code is unchanged by these fixes.

#### Review 2 fixes (2026-11-06)

Review 2 passed with three small findings; each guard was checked by mutation, then the file
restored from a copy. **The end's revoke:** probe tests hold the harness's `endSession`, and
the registration of an open still in flight, and read the credential while the end is still
under way; a third ends a period whose open failed while its turn runs (no revoke, the
operator's end). `revokePeriod` → `void 0` fails the first two. `main`'s importer had the same
gap: its stop tests looked only after the stop returned, when the scope had revoked anyway,
and the importer suite still passes under that mutation; the one core `end` is now guarded
for both. **One reader of the question:** `state.question` is now the docked question, so an
owner that cannot dismiss holds no `not_resumable` (or unsendable `message`) question there,
and a dot reading it agrees with the dock. Picked over a second `dockedQuestion` field so
nothing can read the raw one by mistake. The rule needs "can a message go", so the box's
`blocked` is the state's `messageBlocked`, and the importer's "no model" fact goes to the
state's constructor beside the live feed. The importer can dismiss, so its dot, dock and box
read as on `main`. **Dismiss without the ability:** a state test finds no call at all, not
even `stop`. Gates (`--force`, memory-capped): typecheck 3/3; test: server 2032, web unit
754, web DOM 637, all passing; build 3/3; lint clean; format:check only
`sprint-roadmap.html`.

## Order

Slices run **one at a time** on branch `a6-chat-revamp`, each committed by its implementer.
After each, a separate reviewer agent reviews the code against its brief and the design,
and checks the UI in a real browser (headless Chrome over CDP on the dev server) at tablet
width and up. Fixes go back to the implementer; the next slice starts after review passes.

F1, F2, F3, F4, F5, F6, F7, F8, F10, F9, U1, U10, U14, U12, U11, U2, U7, U3, U4, U5, U6, U9,
U8, U8b, U13, A7-Q, A7-S, F12.

## Known issues found along the way (not in any slice)

- **By design for V1 (U13 review 6).** A pasted line that names one of this session's own
  uploads in T3's attachment-line format is drawn as words live, but a replay after a
  reload reads it as a chip for that file, and the paragraph break around it collapses.
  Only this session's stored uploads are ever chips, so nothing outside the session can be
  named this way. The V2 gate refusal is where forged lines are refused.
- **V2 (U13 review 6).** No stall timer on OpenCode's event stream: OpenCode sends a
  heartbeat every 15 s, but a connection that stays open and goes quiet is neither an end
  nor a failure, so it never shows `reconnecting` and the chat shows no notice while
  narration has stopped. Recorded as a `V2(chat):` note at `resubscribing`
  (`harness/openCodeEvents.ts`).

- The **built** server (`bun dist/main.js`) cannot open Claude Code sessions: it refuses
  `import_ungated` because it resolves the policy hook at `apps/plugins/claudeCodeGate.ts`,
  which does not exist; `bun src/main.ts` works. Predates this work (found in F4's review).
- **Decided (operator, 2026-11-04): intended.** Importer (and goal) Claude Code CLIs load the operator's
  _user_ settings (`settingSources: ["user", …]`, `claudeCodeClient.ts:~1478`). Seen live in
  F5's review: the operator's own hooks ran against the importer, the superpowers
  SessionStart context was injected into it, and the operator's episodic-memory MCP server
  ran as its child — so the importer agent could search the operator's past conversations.
  The source comment justifies the setting only by the gate in `.claude/settings.local.json`.
- **Decided (operator, 2026-11-04): V2.** Recorded as `V2(chat):` notes in `harness/ownedProcesses.ts` and `policy/service.ts`. Real containment of an agent CLI and its tools. F5 kills a
  Claude Code CLI's process group and its descendants found in `/proc`; a tool that
  detaches itself (its own session, `setsid`, a plugin's sync process) can still escape. A
  cgroup per CLI would contain everything it starts. The gate's list of ended sessions is
  in memory only, so a CLI orphaned by a hard server kill is allowed again after a restart.
- **Decided (operator, 2026-11-04): intended**, as for Claude Code. An importer's OpenCode session listed a global `bit` MCP
  server (`bit_ingest`, `bit_retrieve`) in its tool catalogue, most likely from the
  operator's global OpenCode config — so an importer session could call tools outside what
  bit grants it (F7 review). Same class as the Claude Code user-settings item above.
- **Decided (operator, 2026-11-04): task U14.** Subagent activity. When an importer uses a subagent
  (possible because it loads the operator's user settings), its thinking, tool calls and
  replies appear live as the importer's own rows, but vanish on reload — the CLI keeps a
  subagent's transcript in a separate `subagents/` folder the replay does not read (F10
  review). Choose: replay subagent transcripts labelled as a subagent's, or keep subagent
  frames out of the live chat. Tied to the user-settings decision above.
- **Decided (operator, 2026-11-04): fine** — bit delegates to the harnesses and does not manage how they handle images. Evidence leaving the session directory. Claude Code keeps a
  full-size copy of every uploaded image in `/tmp/claude-<uid>/<project>/<session>/images/`
  and a JPEG copy in its transcript under `~/.claude/projects` (F9 review). Same class as the
  user-settings item.
- **Decided (operator, 2026-11-04): implement** — see U13 step 0. A line in the operator's text (e.g. pasted
  from a target page) shaped like `[Attached file "x" is saved at: /some/path]` is
  indistinguishable to the _agent_ from a real attachment line. The replay no longer trusts
  such lines (F9 fix), but the live prompt does; a per-message nonce on real lines would
  close it. Treated as ordinary prompt injection for V1.
  **Done in U13, tightened in U13 review 1:** the real block's header says it is bit's and
  the last in the message, and counts any lines in the operator's text imitating it (a
  file-less message with such lines gets the header alone); the header carries an
  HMAC-SHA256 seal under a key in `HUNT_ROOT/attachment-seal.key` over the session id,
  the header and the file lines, and a replay reads a block only when its seal verifies
  (`harness/attachments.ts`).
  **U13 review 3:** messages a harness hands to the model together (Claude Code joins steers
  it takes at once; OpenCode puts waiting messages in one call) each end in a block, so the
  header no longer says it is last: each operator header names the codes of the session's
  unanswered messages as bit's (newest 16, under the seal), and a prompt bit writes (a
  run's task, a planner round) ends in a briefing block instead.
  **Reversed (operator, 2026-11-05):** the sealed block above is cut; bit writes T3's plain
  lines (see Decisions). A forged line in pasted text is now ordinary prompt injection, out of
  scope until the V2 gate refuses an agent's reads outside the session's `uploads/`. bit still
  never lists a path outside that folder (`withAttachmentLines` throws), and a replay draws a
  chip only for a line naming a file in this session's `uploads/` (a gone one as "no longer
  stored"). Old dev transcripts with sealed blocks now show those blocks as words.
- **Found in U13 review 3, half fixed:** ending a goal left its idle goal-chat CLI running
  (about 800 MB with its MCP servers). The operator's End goal route now closes the goal's
  conversation. A goal the goal agent ends itself (`end_goal`) still keeps its session until
  the server stops, because the call comes from inside that session's own turn — a
  `V2(chat):` note at `endGoal` in `http/browserApi.ts`.
- **Not done, operator may want it:** the importer prompt does not tell agents about the
  blockquote source convention (a last line starting with `—` renders as the quote's
  source, U10). Adding it changes the prompt and needs the F1 prompt-hash pins in
  `apps/server/src/agent/registry.test.ts` updated. The source line is the agent's claim,
  not a checked citation.
- **Not decided (found in U5's live runs, 2026-11-04): a reply longer than 4,000 characters
  is cut, live and after a reload.** The server caps every narration field at
  `NARRATION_FIELD_MAX` (`agentHarness.ts`), a finished reply included, and the replay caps
  the same way (`projectReplay`), so the thread ends a long answer with `… (shortened)` and
  the rest is nowhere on the page — seen on both Haiku 4.5 (a 30-term glossary, ~3,950
  shown) and GLM 5.3 Flash. U5 says so while the block streams ("writing… — shown here up
  to 4,000 characters"); whether replies should have a larger cap, or none, is the
  operator's call. GLM 5.3 Flash's thinking passes the cap often (a 33 s thought).
  **Decided (U5 review, 2026-11-05):** a finished reply has its own cap,
  `REPLY_FIELD_MAX` = 32,000 characters, live and on replay (`truncateReply`); thinking,
  every tool field and every partial stay at 4,000. A reply streaming past 4,000 says
  "writing… — the rest shows when it finishes", and its finished block brings the whole.
- **Found in U5's live runs, not U5's:** a reload of a session that is still running draws
  "You are reading an earlier session. Your next message continues it…" above it, as for a
  session the page opened from the picker, while the turn runs with Stop under it.
