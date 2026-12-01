/**
 * How long one MCP tool call may run before something gives up (findings loop F4).
 *
 * A positive `record_observation` holds its call open while a triager checks the claim, so
 * the call has to outlast a triage of a few minutes. Three things can end a silent call
 * first, and this probe measures each on bit's own MCP stack (`McpServer.layerHttp`,
 * revision 2026-07-28, one POST per call, answered when the tool returns):
 *
 * 1. **bit's listener.** `Bun.serve`'s `idleTimeout` closes a connection that carries no
 *    bytes for that long, a request still being answered included.
 * 2. **Claude Code's MCP client**, through the Agent SDK, on an `http` server.
 * 3. **Pi**, whose bit tools are an extension that calls the endpoint with Node's `fetch`.
 *
 * Run from `apps/server`:
 *
 *   bun src/spike/toolCallLimitProbe.ts serve <port> <idleSeconds> [untimed]
 *   bun src/spike/toolCallLimitProbe.ts cc <url> <seconds> [model]
 *   node --experimental-strip-types src/spike/toolCallLimitProbe.ts fetch <url> <seconds>
 *
 * `serve` starts the slow endpoint (`untimed` lifts the idle timeout for each tool call with
 * `server.timeout(request, 0)`, as the control plane does for a worker's calls); `cc` has a
 * real Claude Code session call `wait(seconds)` once and prints what came back and after how
 * long; `fetch` makes the same call the Pi extension makes, under Node.
 *
 * ## Measured, 2026-12-01 (Bun 1.4.3, Agent SDK's CLI, Node 24.17, Pi 1.6.1)
 *
 * See the table in `bit-plans/findings-loop/f4-report.md`; the constants that follow from
 * it are `TRIAGE_BUDGET_MS` (`run/triage.ts`) and the per-request `server.timeout` in
 * `http/controlPlane.ts`.
 */
import { Duration, Effect, Layer, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter } from "effect/http";

const [mode, ...rest] = process.argv.slice(2);

const PROTOCOL = "2026-07-28";

const serve = async (port: number, idleSeconds: number, untimed: boolean) => {
  const Wait = Tool.make("wait", {
    description:
      "Waits the given number of seconds and then answers how long it waited.",
    parameters: Schema.Struct({ seconds: Schema.Number }),
    success: Schema.Struct({ waited: Schema.Number }),
  });
  const kit = Toolkit.make(Wait);
  const handlers = kit.toLayer(
    Effect.succeed(
      kit.of({
        wait: ({ seconds }) =>
          Effect.gen(function* () {
            console.log(`[serve] wait(${String(seconds)}) started`);
            yield* Effect.sleep(Duration.seconds(seconds));
            console.log(`[serve] wait(${String(seconds)}) answering`);
            return { waited: seconds };
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                console.log(`[serve] wait(${String(seconds)}) interrupted`);
              }),
            ),
          ),
      }),
    ),
  );
  const application = McpServer.toolkit(kit).pipe(
    Layer.provide(handlers),
    Layer.provide(
      McpServer.layerHttp({
        name: "slow",
        version: "1",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      }),
    ),
  );
  const web = HttpRouter.toWebHandler(application, { disableLogger: true });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: idleSeconds,
    fetch: (request, running) => {
      if (untimed && request.headers.get("mcp-method") === "tools/call")
        running.timeout(request, 0);
      return web.handler(request);
    },
  });
  console.log(
    `[serve] http://127.0.0.1:${String(server.port)}/mcp idleTimeout=${String(idleSeconds)}s untimed=${String(untimed)}`,
  );
  await new Promise(() => undefined);
};

/** The call the Pi extension makes (`harness/piBitTools.extension.ts`, `rpc`). */
const viaFetch = async (url: string, seconds: number) => {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-method": "tools/call",
        "mcp-protocol-version": PROTOCOL,
        "mcp-name": "wait",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "wait",
          arguments: { seconds },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": {
              name: "probe",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await response.text();
    console.log(
      JSON.stringify({
        leg: "fetch",
        runtime: typeof Bun === "undefined" ? "node" : "bun",
        seconds,
        elapsed: (Date.now() - started) / 1000,
        status: response.status,
        body: text.slice(0, 200),
      }),
    );
  } catch (cause) {
    const error = cause as { message?: string; cause?: { code?: string } };
    console.log(
      JSON.stringify({
        leg: "fetch",
        runtime: typeof Bun === "undefined" ? "node" : "bun",
        seconds,
        elapsed: (Date.now() - started) / 1000,
        error: error.message,
        code: error.cause?.code,
      }),
    );
  }
};

const viaClaudeCode = async (url: string, seconds: number, model: string) => {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const started = Date.now();
  let called: number | undefined;
  const run = query({
    prompt: `Call the wait tool of the slow MCP server exactly once with seconds=${String(seconds)}. Do not retry it if it fails. Then reply with exactly what the tool returned or the error text, nothing else.`,
    options: {
      model,
      permissionMode: "dontAsk",
      allowedTools: ["mcp__slow"],
      mcpServers: {
        slow: {
          type: "http",
          url,
          alwaysLoad: true,
          // The per-server limit Claude Code names in its own abort message.
          ...(process.env.PROBE_SERVER_TIMEOUT === undefined
            ? {}
            : { timeout: Number(process.env.PROBE_SERVER_TIMEOUT) }),
        } as never,
      },
      persistSession: false,
      ...(process.env.PROBE_ENV === undefined
        ? {}
        : {
            env: {
              ...process.env,
              ...(JSON.parse(process.env.PROBE_ENV) as Record<string, string>),
            },
          }),
    },
  });
  for await (const message of run) {
    if (message.type === "assistant")
      for (const block of message.message.content)
        if (block.type === "tool_use") {
          called = Date.now();
          console.log(`[cc] tool_use ${block.name}`);
        }
    if (message.type === "user" && Array.isArray(message.message.content))
      for (const block of message.message.content)
        if (typeof block === "object" && block.type === "tool_result")
          console.log(
            JSON.stringify({
              leg: "cc",
              model,
              seconds,
              elapsed: (Date.now() - (called ?? started)) / 1000,
              isError: block.is_error === true,
              result: (typeof block.content === "string"
                ? block.content
                : JSON.stringify(block.content)
              ).slice(0, 300),
            }),
          );
    if (message.type === "result")
      console.log(`[cc] done after ${String((Date.now() - started) / 1000)}s`);
  }
};

if (mode === "serve")
  await serve(Number(rest[0]), Number(rest[1]), rest[2] === "untimed");
else if (mode === "fetch") await viaFetch(rest[0] ?? "", Number(rest[1]));
else if (mode === "cc")
  await viaClaudeCode(rest[0] ?? "", Number(rest[1]), rest[2] ?? "haiku");
else {
  console.error(
    "usage: serve <port> <idleSeconds> [untimed] | cc <url> <seconds> [model] | fetch <url> <seconds>",
  );
  process.exit(2);
}
