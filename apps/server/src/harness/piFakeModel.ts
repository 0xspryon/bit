/**
 * A scripted model for driving a real `pi --mode rpc` in tests: an OpenAI-compatible chat
 * completions endpoint whose every answer is decided by the conversation, not by a model.
 *
 * Grown from `spike/piMcpIsolationProof.ts`'s fake. **What the "model" does is written in the
 * user's message**: `SCRIPT:[…]` on one line, a JSON list of steps. The newest user message
 * that carries a script is the one followed; the step taken is the number of assistant
 * messages since it, so a tool call's result brings the next step. A message without a
 * script — a steer that only says something, say — keeps the previous script going. A task
 * re-read through `bit_read_task` that carries the same script continues it (slice F fix 1).
 *
 * Steps:
 *
 * - `{ "text": "…", "chunks"?: n, "delayMs"?: ms }` — a reply, streamed in `chunks` pieces
 *   with `delayMs` between them (so a test can Stop mid-reply).
 * - `{ "thinking": "…", "text": "…" }` — a thinking block, then the reply.
 * - `{ "tool": "bash", "args": { … }, "promptTokens"?: n }` — one tool call; with
 *   `promptTokens`, the answer reports that context size instead (to cross a compaction
 *   threshold at a chosen step).
 * - `{ "tools": [{ "tool": "bash", "args": { … } }, …] }` — several tool calls in one
 *   assistant message, as a model that asks two things at once makes them.
 * - `{ "status": 429, "error": "…" }` — the provider refuses this call.
 * - `{ "hang": true }` — never answers: the call stays in flight until the client goes away.
 *
 * A call that offers **no tools** is Pi's own summarisation for a compaction; where the
 * script's step would be a tool call, it is answered with {@link FAKE_COMPACTION_SUMMARY},
 * after `summary.delayMs` (a test's way to keep a compaction in flight).
 *
 * Usage is reported on every answer: `prompt_tokens` grows with the conversation (100 per
 * message), so a context reading can be told from a stale one.
 *
 * Test support only. Nothing in the server imports it.
 */

import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeStep =
  | {
      readonly text: string;
      readonly thinking?: string;
      readonly chunks?: number;
      readonly delayMs?: number;
    }
  | {
      readonly tool: string;
      readonly args: unknown;
      /** The `prompt_tokens` this answer reports, in place of 100 per message. */
      readonly promptTokens?: number;
    }
  | {
      readonly tools: readonly {
        readonly tool: string;
        readonly args: unknown;
      }[];
    }
  | { readonly status: number; readonly error: string }
  | { readonly hang: true };

export interface FakeModelRequest {
  /** The model id asked for. */
  readonly model: string;
  /** The tool names offered to the model on this call. */
  readonly tools: readonly string[];
  /** Every message's role and text, as sent. */
  readonly messages: readonly {
    readonly role: string;
    readonly text: string;
  }[];
  /** The request's `reasoning_effort`, where Pi sent one (a thinking level, mapped). */
  readonly reasoningEffort: string | undefined;
}

/**
 * A shell command for a step's `bash` call that runs until {@link releaseCall} is called for
 * the same folder: a call in flight for exactly as long as the test needs it, where a
 * `sleep` has to be long enough for the slowest machine. It prints `slept`. Once released,
 * the folder's later held calls return at once.
 */
export const heldCall = (folder: string): string =>
  `while [ ! -e '${join(folder, HELD_CALL_FILE)}' ]; do sleep 0.02; done; echo slept`;

/** Lets every {@link heldCall} of the folder end. */
export const releaseCall = (folder: string): void =>
  writeFileSync(join(folder, HELD_CALL_FILE), "");

const HELD_CALL_FILE = "held-call-released";

/**
 * Whether no Pi process a harness recorded is running any more, given up to 2 s: for a file
 * whose tests share one harness and end their sessions after each. The record of a process
 * that is gone is removed, as the next server's reaper would: one stays behind when a
 * world was disposed of while its supervisor was ending the session, which cuts that end
 * short once it has closed Pi's stdin, and Pi then exits by itself.
 */
export const noPiLeft = async (records: string): Promise<boolean> => {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const left = existsSync(records) ? readdirSync(records) : [];
    for (const name of left)
      if (!existsSync(`/proc/${name.replace(/\.json$/, "")}`))
        rmSync(join(records, name), { force: true });
    if (left.length === 0) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** What the fake answers Pi's summarisation call with: a compaction's summary. */
export const FAKE_COMPACTION_SUMMARY =
  "Summary: the work so far, as the fake tells it.";

export interface FakeModel {
  readonly url: string;
  readonly requests: FakeModelRequest[];
  /**
   * How Pi's summarisation call is answered: after `delayMs`, which a test sets to keep a
   * compaction in flight (0 at first). Mutable: the test's to move.
   */
  readonly summary: { delayMs: number };
  readonly stop: () => Promise<void>;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part: { text?: unknown }) =>
            typeof part?.text === "string" ? part.text : "",
          )
          .join("")
      : "";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Starts the fake on a free port of 127.0.0.1. */
export const startFakeModel = (): FakeModel => {
  const requests: FakeModelRequest[] = [];
  const summary = { delayMs: 0 };
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (request.method === "GET")
        return Response.json({
          object: "list",
          data: [{ id: "fake-1", object: "model" }],
        });
      const body = (await request.json()) as {
        model?: string;
        messages?: { role: string; content: unknown }[];
        tools?: { function?: { name?: string } }[];
        reasoning_effort?: unknown;
      };
      const messages = body.messages ?? [];
      requests.push({
        model: body.model ?? "",
        tools: (body.tools ?? []).map((tool) => tool.function?.name ?? "?"),
        messages: messages.map((message) => ({
          role: message.role,
          text: textOf(message.content),
        })),
        reasoningEffort:
          typeof body.reasoning_effort === "string"
            ? body.reasoning_effort
            : undefined,
      });
      /*
       * The script is in the newest user message that carries one — or, since goal port slice
       * F, in the newest tool result that does: a session's task (the intent's question with
       * its script) reaches it through `bit_read_task`, not in its first message. A session
       * prompted with only the task trigger, with `bit_read_task` offered and not yet called,
       * calls it first, as a well-behaved agent does.
       */
      const scriptIn = (message: { role: string; content: unknown }) => {
        const text = textOf(message.content);
        if (!text.includes("SCRIPT:")) return undefined;
        if (message.role === "user") return text;
        if (message.role !== "tool") return undefined;
        const found: string[] = [];
        const walk = (value: unknown): void => {
          if (typeof value === "string") {
            if (value.includes("SCRIPT:")) found.push(value);
            else if (value.trim().startsWith("{")) {
              try {
                walk(JSON.parse(value));
              } catch {
                // Not JSON: nothing nested.
              }
            }
          } else if (Array.isArray(value)) value.forEach(walk);
          else if (value !== null && typeof value === "object")
            Object.values(value).forEach(walk);
        };
        try {
          walk(JSON.parse(text));
        } catch {
          found.push(text);
        }
        return found[0];
      };
      let start = -1;
      let scripted: string | undefined;
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        const found = message === undefined ? undefined : scriptIn(message);
        if (found !== undefined) {
          start = index;
          scripted = found;
          break;
        }
      }
      /*
       * A re-read of an unchanged task (slice F fix 1): a tool result carrying the same script
       * as an earlier one continues that script rather than restarting it, so a script can
       * call `bit_read_task` again — after a gate refusal — and go on to its next step. Back
       * to the earliest such result, never past a user message that carries a script.
       */
      if (start >= 0 && messages[start]?.role === "tool") {
        for (let index = start - 1; index >= 0; index--) {
          const message = messages[index];
          if (message === undefined) continue;
          const found = scriptIn(message);
          if (found === undefined) continue;
          if (message.role !== "tool" || found !== scripted) break;
          start = index;
        }
      }
      const offered = (body.tools ?? []).map((tool) => tool.function?.name);
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const readTask =
        start < 0 &&
        offered.includes("bit_read_task") &&
        lastUser !== undefined &&
        textOf(lastUser.content).includes("bit_read_task") &&
        !messages.some((message) => message.role === "tool");
      let step: FakeStep = readTask
        ? { tool: "bit_read_task", args: {} }
        : { text: "ok" };
      if (start >= 0) {
        const raw =
          (scripted ?? "").split("SCRIPT:")[1]?.split("\n")[0] ?? "[]";
        const script = JSON.parse(raw) as FakeStep[];
        const taken = messages
          .slice(start + 1)
          .filter((message) => message.role === "assistant").length;
        step = script[taken] ?? { text: "done" };
      }
      /*
       * A call that offers no tools is not a turn of the session: it is Pi summarising the
       * conversation for a compaction, and the text it was given quotes the script. A tool
       * call there fails the compaction ("Summarization attempted to call a tool"), so it
       * gets a summary instead (PC fix 1).
       */
      if (offered.length === 0 && ("tool" in step || "tools" in step)) {
        step = { text: FAKE_COMPACTION_SUMMARY };
        if (summary.delayMs > 0) await sleep(summary.delayMs);
      }
      if ("status" in step) {
        return Response.json(
          { error: { message: step.error, type: "fake", code: step.status } },
          { status: step.status },
        );
      }
      if ("hang" in step) {
        return new Response(
          new ReadableStream({
            start() {
              // Never enqueues and never closes.
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      calls += 1;
      const id = `chatcmpl-${String(calls)}`;
      const base = {
        id,
        object: "chat.completion.chunk",
        created: 0,
        model: body.model ?? "fake",
      };
      const promptTokens =
        "tool" in step && step.promptTokens !== undefined
          ? step.promptTokens
          : 100 * messages.length;
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 10,
        total_tokens: promptTokens + 10,
      };
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      const encoder = new TextEncoder();
      const answer = step;
      return new Response(
        new ReadableStream({
          async start(controller) {
            const send = (value: unknown) => {
              try {
                controller.enqueue(encoder.encode(frame(value)));
                return true;
              } catch {
                return false;
              }
            };
            const toolCalls =
              "tool" in answer
                ? [answer]
                : "tools" in answer
                  ? answer.tools
                  : undefined;
            if (toolCalls !== undefined) {
              send({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: null,
                      tool_calls: toolCalls.map((call, index) => ({
                        index,
                        // One id per call, so a test can tell them apart.
                        id: `call_${String(calls)}${index === 0 ? "" : `_${String(index)}`}`,
                        type: "function",
                        function: {
                          name: call.tool,
                          arguments: JSON.stringify(call.args),
                        },
                      })),
                    },
                    finish_reason: null,
                  },
                ],
              });
            } else if ("text" in answer) {
              if (answer.thinking !== undefined) {
                send({
                  ...base,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        reasoning_content: answer.thinking,
                      },
                      finish_reason: null,
                    },
                  ],
                });
              }
              const chunks = Math.max(1, answer.chunks ?? 1);
              const size = Math.ceil(answer.text.length / chunks);
              for (let at = 0; at < answer.text.length; at += size) {
                if (at > 0 && answer.delayMs !== undefined)
                  await sleep(answer.delayMs);
                const ok = send({
                  ...base,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        content: answer.text.slice(at, at + size),
                      },
                      finish_reason: null,
                    },
                  ],
                });
                if (!ok) return;
              }
            }
            send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason:
                    toolCalls !== undefined ? "tool_calls" : "stop",
                },
              ],
            });
            send({ ...base, choices: [], usage });
            try {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } catch {
              // The client went away.
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    requests,
    summary,
    stop: () => server.stop(true),
  };
};

/**
 * A `models.json` for a temporary `PI_CODING_AGENT_DIR` pointing provider `fake` at a fake
 * model: models `fake-1` (window 200 000) and `fake-2` (window 100 000), which do not
 * reason, and `fake-think` (window 100 000), which reasons at `low` and `high` only: its
 * `thinkingLevelMap` refuses `off`, `minimal` and `medium`, and maps neither `xhigh` nor
 * `max`, so Pi offers neither (`getSupportedThinkingLevels`, pi-ai 1.5.2).
 */
export const fakeModelsJson = (url: string): string =>
  JSON.stringify(
    {
      providers: {
        fake: {
          baseUrl: `${url}/v1`,
          api: "openai-completions",
          apiKey: "fake",
          models: [
            { id: "fake-1", name: "Fake One", contextWindow: 200_000 },
            { id: "fake-2", name: "Fake Two", contextWindow: 100_000 },
            {
              id: "fake-think",
              name: "Fake Think",
              contextWindow: 100_000,
              reasoning: true,
              thinkingLevelMap: { off: null, minimal: null, medium: null },
            },
          ].map((model) => ({
            ...model,
            maxTokens: 8_000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          })),
        },
      },
    },
    null,
    1,
  );
