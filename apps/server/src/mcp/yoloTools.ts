/**
 * Which tools a planner round's endpoint lists, by whether the round opened in **YOLO mode**
 * (round yolo1).
 *
 * A role's endpoint has one toolkit for every session on it, and two of a round's tools are
 * for YOLO mode alone: the main agent's (and its fallback's) `decide_waiting`, and the
 * butler's `decide_constraint`, which stands in `judge_constraint`'s place. A tool that can
 * only be refused costs every other round its description and tempts a model to call it, so
 * the answer to `tools/list` leaves it out. The library's own switch (`EnabledWhen`) knows
 * the client and not the grant, hence the answer is edited here.
 *
 * Listing is all this decides. What a call may do is the store's: it reads whether the goal
 * is in YOLO mode in the transaction that decides (`store.decideWaiting`).
 */
import { toolsNotOffered } from "@bit/prompts";
import { Effect, Option, Stream } from "effect";
import { HttpBody, HttpServerResponse } from "effect/http";

import type { CallerContext } from "../persistence/store";

/** The tools this caller's list leaves out. */
export const hiddenTools = (caller: CallerContext): readonly string[] => {
  switch (caller._tag) {
    case "round":
      return toolsNotOffered(
        caller.fallback === true ? "fallback" : "main",
        caller.yolo === true,
      );
    case "butler":
      return toolsNotOffered("butler", caller.yolo === true);
    default:
      return [];
  }
};

/** Whether a request's body asks for the tool list. */
export const asksForTools = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  (body as { readonly method?: unknown }).method === "tools/list";

const withoutTools = (message: string, hidden: readonly string[]): string => {
  const parsed = JSON.parse(message) as {
    readonly result?: { readonly tools?: unknown };
  };
  const tools = parsed.result?.tools;
  return Array.isArray(tools)
    ? JSON.stringify({
        ...parsed,
        result: {
          ...parsed.result,
          tools: (tools as readonly { readonly name?: unknown }[]).filter(
            (tool) => !hidden.some((name) => name === tool.name),
          ),
        },
      })
    : message;
};

/** The answer's text without `hidden`: plain JSON, or the `data:` lines of an event stream. */
export const listedWithout = (
  text: string,
  hidden: readonly string[],
): string =>
  text
    .split("\n")
    .map((line) => {
      const prefix = line.startsWith("data: ") ? "data: " : "";
      const message = line.slice(prefix.length);
      return message.startsWith("{")
        ? `${prefix}${withoutTools(message, hidden)}`
        : line;
    })
    .join("\n");

/** The `tools/list` answer as this caller may see it. */
export const toolsListedFor = Effect.fnUntraced(function* (
  caller: CallerContext,
  response: HttpServerResponse.HttpServerResponse,
) {
  const hidden = hiddenTools(caller);
  if (hidden.length === 0) return response;
  const body = response.body;
  const bytes =
    body._tag === "Uint8Array"
      ? Option.some(body.body)
      : body._tag === "Stream"
        ? yield* Stream.runCollect(body.stream).pipe(
            Effect.map((chunks) => Buffer.concat([...chunks])),
            Effect.option,
          )
        : Option.none<Uint8Array>();
  if (Option.isNone(bytes)) return response;
  return HttpServerResponse.setBody(
    response,
    HttpBody.text(
      listedWithout(new TextDecoder().decode(bytes.value), hidden),
      "contentType" in body ? body.contentType : undefined,
    ),
  );
});
