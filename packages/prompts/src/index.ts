/**
 * `@bit/prompts`: every word bit says to an agent, as editable text (goal-loop slice 3).
 *
 * - **Roles** (`roles.ts`): each role's id and **its MCP tool names — the single source** the
 *   server builds each role's endpoint from. A prompt never grants a tool.
 * - **The template engine** (`template.ts`): `{{ V.name }}` placeholders, locked blocks as
 *   typed parts, `render`, and `validate` — the checks that block a save (A10 T7).
 * - **The tag** (`tag.ts`): `<bit_message kind="…">`, round every message bit sends, and how
 *   a replay recognises one.
 * - **bit's built-in text** (`importer.ts`, `goalAgent.ts`, `round.ts`, `channels.ts`,
 *   `worker.ts`) and the
 *   catalogue of definitions and briefs with their computed revisions (`catalogue.ts`).
 * - **The scope block** (`scope.ts`), one renderer for every agent that is told the scope.
 * - **Mock scenarios** for the preview (`mock.ts`), which never read real goals.
 *
 * Browser-safe: it imports `@bit/contracts` and nothing of the server, Bun or Node, so the
 * web app renders previews and checks drafts with the same code the server sends with.
 */
export * from "./roles";
export * from "./agents";
export * from "./task";
export * from "./template";
export * from "./tag";
export * from "./scope";
export * from "./servicePermissions";
export * from "./facts";
export * from "./constraints";
export * from "./importer";
export * from "./goalAgent";
export * from "./round";
export * from "./fallback";
export * from "./mainEvaluator";
export * from "./workerEvaluator";
export * from "./fallbackWorker";
export * from "./sideQuest";
export * from "./channels";
export * from "./pause";
export * from "./yolo";
export * from "./sessionState";
export * from "./worker";
export * from "./sessionTie";
export * from "./triager";
export * from "./proxyTools";
export * from "./reportReview";
export * from "./catalogue";
export * from "./mock";
export * from "./roleSystemPrompt";
export * from "./agentPreview";
export * from "./briefFiles";
