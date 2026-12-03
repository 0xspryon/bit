/**
 * The spike's Pi extension gives the model an answer bit sends once (ST2 review 3, R6).
 *
 * ST2 sent `read_surface`'s answer as `structuredContent` with an empty `content` beside
 * it. The live extension (harness/piBitTools.extension.ts) printed the JSON from the
 * structured half then; the spike it was promoted from only did so when `content` was
 * absent, and handed the model nothing. Since ST3c (item 11) every bit tool answers in one
 * text block (`textOnlyResult`, mcp/server.ts), which both read as the answer; the
 * structured case stays covered for a server of that older form.
 */
import { describe, expect, test } from "bun:test";

import bitTools from "./piBitTools.extension";

describe("the spike's Pi extension: what a bit tool's answer is to the model", () => {
  test("an answer sent once, as structuredContent with an empty content, reaches the model as that JSON; one sent both ways reaches it as its text", async () => {
    // An MCP endpoint of this test's own that offers two tools and answers each one way.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const call = (await request.json()) as {
          method: string;
          params: { name?: string };
        };
        const result =
          call.method === "tools/list"
            ? { tools: [{ name: "read_surface" }, { name: "read_intent" }] }
            : call.params.name === "read_surface"
              ? { content: [], structuredContent: { nodes: 2 } }
              : {
                  content: [{ type: "text", text: '{"intent_id":"i-1"}' }],
                  structuredContent: { intent_id: "i-1" },
                };
        return Response.json({ jsonrpc: "2.0", id: 1, result });
      },
    });
    type Registered = Parameters<
      Parameters<typeof bitTools>[0]["registerTool"]
    >[0];
    const tools: Registered[] = [];
    process.env.BIT_MCP_URL = `http://127.0.0.1:${String(server.port)}/mcp`;
    process.env.BIT_MCP_TOKEN = "test-bearer";
    try {
      await bitTools({ registerTool: (tool) => void tools.push(tool) });
      expect(tools.map((tool) => tool.name)).toEqual([
        "bit_read_surface",
        "bit_read_intent",
      ]);
      const answers = [];
      for (const tool of tools)
        answers.push(await tool.execute("call_1", {}, undefined));
      expect(answers).toEqual([
        {
          content: [{ type: "text", text: '{"nodes":2}' }],
          details: { nodes: 2 },
        },
        {
          content: [{ type: "text", text: '{"intent_id":"i-1"}' }],
          details: { intent_id: "i-1" },
        },
      ]);
    } finally {
      delete process.env.BIT_MCP_URL;
      delete process.env.BIT_MCP_TOKEN;
      await server.stop(true);
    }
  });
});
