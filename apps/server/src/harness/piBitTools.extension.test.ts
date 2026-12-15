/**
 * The extension's load-time rules that need no Pi process: what it does with and without
 * an endpoint and a credential. The rest — tools reaching bit, the bearer kept out of the
 * agent's shells — runs against a real `pi --mode rpc` in `piClient.test.ts`.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import bitTools, {
  checkedRead,
  confine,
  confinementOf,
  openForRead,
} from "./piBitTools.extension";

const CONFINE_KEPT = Symbol.for("bit.piBitTools.confine");

const KEPT = Symbol.for("bit.piBitTools.endpoint");
const QUESTION_KEPT = Symbol.for("bit.piBitTools.questionKey");

interface Tool {
  name: string;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{
    content: { type: string; text?: string }[];
    details: unknown;
  }>;
}

const registered: string[] = [];
const tools: Tool[] = [];
const pi = {
  registerTool: (definition: Tool) => {
    registered.push(definition.name);
    tools.push(definition);
  },
};

afterEach(() => {
  registered.length = 0;
  tools.length = 0;
  delete process.env.BIT_MCP_URL;
  delete process.env.BIT_MCP_TOKEN_FD;
  delete process.env.BIT_QUESTION_KEY;
  delete (globalThis as { [KEPT]?: unknown })[KEPT];
  delete (globalThis as { [QUESTION_KEPT]?: unknown })[QUESTION_KEPT];
});

/** A tool context whose `input` dialog answers with `answer`, recording what it was asked. */
const dialog = (
  answer: (signal: AbortSignal | undefined) => Promise<string | undefined>,
) => {
  const asked: { title: string; placeholder: string | undefined }[] = [];
  const ctx = {
    ui: {
      input: (
        title: string,
        placeholder?: string,
        options?: { signal?: AbortSignal },
      ) => {
        asked.push({ title, placeholder });
        return answer(options?.signal);
      },
    },
  };
  return { asked, ctx };
};

const QUESTIONS = { questions: [{ question: "Which colour?" }] };

const askTool = async (): Promise<Tool> => {
  process.env.BIT_QUESTION_KEY = "k-123";
  await bitTools(pi as never);
  const tool = tools.find((each) => each.name === "ask_user_question");
  if (tool === undefined) throw new Error("no question tool");
  return tool;
};

describe("bit's question tool", () => {
  test("offered only with a key, which leaves the environment", async () => {
    await bitTools(pi as never);
    expect(registered).toEqual([]);
    await askTool();
    expect(registered).toEqual(["ask_user_question"]);
    expect(process.env.BIT_QUESTION_KEY).toBeUndefined();
  });

  test("asks one input dialog titled with the key, the set and its call as JSON, and returns bit's words", async () => {
    const tool = await askTool();
    const { asked, ctx } = dialog(() =>
      Promise.resolve(
        JSON.stringify({
          outcome: "answered",
          text: "The operator answered: Red",
          answers: { "Which colour?": ["Red"] },
        }),
      ),
    );
    const result = await tool.execute(
      "call_9",
      QUESTIONS,
      undefined,
      undefined,
      ctx,
    );
    expect(asked.map((each) => each.title)).toEqual(["bit-question:k-123"]);
    expect(JSON.parse(asked[0]?.placeholder ?? "")).toEqual({
      callId: "call_9",
      ...QUESTIONS,
    });
    expect(result.content).toEqual([
      { type: "text", text: "The operator answered: Red" },
    ]);
    expect(result.details).toEqual({ answers: { "Which colour?": ["Red"] } });
  });

  test("a dismissal, a Stop, an empty dialog and an unreadable answer are each the call's error", async () => {
    const tool = await askTool();
    const failure = (
      answer: (signal: AbortSignal | undefined) => Promise<string | undefined>,
      signal?: AbortSignal,
    ) =>
      tool
        .execute("call_9", QUESTIONS, signal, undefined, dialog(answer).ctx)
        .then(
          () => "returned",
          (error: unknown) => String(error),
        );
    expect(
      await failure(() =>
        Promise.resolve(
          JSON.stringify({ outcome: "dismissed", text: "declined" }),
        ),
      ),
    ).toBe("Error: declined");
    const stop = new AbortController();
    expect(
      await failure((signal) => {
        stop.abort();
        return signal?.aborted === true
          ? Promise.resolve(undefined)
          : Promise.resolve("{}");
      }, stop.signal),
    ).toContain("withdrawn");
    expect(await failure(() => Promise.resolve(undefined))).toContain(
      "No answer came",
    );
    expect(await failure(() => Promise.resolve("not json"))).toContain(
      "No answer came",
    );
    // No questions: nothing is asked.
    const { asked, ctx } = dialog(() => Promise.resolve(undefined));
    const empty = await tool
      .execute("call_9", { questions: [] }, undefined, undefined, ctx)
      .then(
        () => "returned",
        (error: unknown) => String(error),
      );
    expect(empty).toContain("needs at least one question");
    expect(asked).toEqual([]);
  });
});

describe("piBitTools at load", () => {
  test("no endpoint: a session given no bit tools runs without them", async () => {
    await bitTools(pi as never);
    expect(registered).toEqual([]);
  });

  test("an endpoint without a credential refuses to load, loudly (slice 2 review, L2)", async () => {
    process.env.BIT_MCP_URL = "http://127.0.0.1:9/api/v1/importer/mcp";
    const thrown = await bitTools(pi as never).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).toContain("no credential");
    expect(registered).toEqual([]);
  });

  test("the endpoint is taken out of the environment either way", async () => {
    process.env.BIT_MCP_URL = "http://127.0.0.1:9/api/v1/importer/mcp";
    await bitTools(pi as never).catch(() => undefined);
    expect(process.env.BIT_MCP_URL).toBeUndefined();
  });
});

describe("what a bit tool's answer is to the model", () => {
  /** An MCP endpoint of this test's own that offers two tools and answers each one way. */
  const serve = () =>
    Bun.serve({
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
              ? // Sent once: the structured answer and no text beside it.
                { content: [], structuredContent: { nodes: 2 } }
              : {
                  content: [{ type: "text", text: '{"intent_id":"i-1"}' }],
                  structuredContent: { intent_id: "i-1" },
                };
        return Response.json({ jsonrpc: "2.0", id: 1, result });
      },
    });

  test("an answer bit sends once, as structuredContent with no text, reaches the model as that JSON; one sent both ways reaches it as its text (ST2 review 2, F2)", async () => {
    const server = serve();
    try {
      // A reload: the endpoint and its bearer are in this process's memory already.
      (globalThis as { [KEPT]?: unknown })[KEPT] = {
        url: `http://127.0.0.1:${String(server.port)}/mcp`,
        token: "test-bearer",
      };
      await bitTools(pi as never);
      expect(registered).toEqual(["bit_read_surface", "bit_read_intent"]);
      const answers = [];
      for (const tool of tools)
        answers.push(
          await tool.execute("call_1", {}, undefined, undefined, undefined),
        );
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
      await server.stop(true);
    }
  });
});

describe("a confined session's read stays in its folder (Follow-ups H)", () => {
  const base = mkdtempSync(join(tmpdir(), "bit-pi-confine-"));
  const folder = join(base, "review");
  const outside = join(base, "outside");
  mkdirSync(join(folder, "proofs"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(folder, "report.md"), "# report");
  writeFileSync(join(folder, "proofs", "req-1.txt"), "GET /");
  writeFileSync(join(outside, "secret.txt"), "token");
  // A link planted in the folder: to a file outside, and to the folder above.
  symlinkSync(join(outside, "secret.txt"), join(folder, "proofs", "link.txt"));
  symlinkSync(outside, join(folder, "up"));

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const read = (path: unknown) => checkedRead(path, folder, [folder]);
  /** What a read that was let through reads, its file let go of after: as Pi's `read` would. */
  const contentOf = (path: unknown): string => {
    const answer = read(path);
    if (!answer.ok) return `refused: ${answer.reason}`;
    try {
      return readFileSync(answer.path, "utf8");
    } finally {
      closeSync(answer.fd);
    }
  };
  /** Whether a descriptor is still open in this process. */
  const isOpen = (fd: number): boolean => {
    try {
      fstatSync(fd);
      return true;
    } catch {
      return false;
    }
  };

  test("a file in the folder is read through the descriptor that was checked, relative or absolute", () => {
    const answer = read("report.md");
    if (!answer.ok) throw new Error(answer.reason);
    expect(answer.path).toBe(`/proc/self/fd/${answer.fd}`);
    closeSync(answer.fd);
    expect(contentOf("report.md")).toBe("# report");
    expect(contentOf(join(folder, "proofs", "req-1.txt"))).toBe("GET /");
    expect(contentOf("./proofs/../report.md")).toBe("# report");
  });

  test("a path that leaves it — by .., by an absolute path, or by a link planted in it — is refused, and nothing is read", () => {
    for (const path of [
      "../outside/secret.txt",
      "proofs/../../outside/secret.txt",
      join(outside, "secret.txt"),
      "/etc/passwd",
      "proofs/link.txt",
      "up/secret.txt",
      "missing.md",
    ]) {
      const answer = read(path);
      expect(answer.ok ? `read ${path}` : "refused").toBe("refused");
      if (!answer.ok) expect(answer.reason).toContain("Nothing was read");
    }
  });

  test("a hard link planted in the folder to a file outside is refused: the file has a second name (Follow-ups H review 1, R1-L1)", () => {
    const hard = join(folder, "proofs", "hard.txt");
    linkSync(join(outside, "secret.txt"), hard);
    try {
      expect(contentOf("proofs/hard.txt")).toBe(
        "refused: proofs/hard.txt is a second name for a file bit did not put in your folder. Nothing was read.",
      );
    } finally {
      rmSync(hard);
    }
  });

  test("the name swapped for a link out after the check still reads the file that was checked (R1-L1, the reviewer's race)", () => {
    const swapped = join(folder, "proofs", "swap.txt");
    writeFileSync(swapped, "INSIDE");
    const answer = read("proofs/swap.txt");
    if (!answer.ok) throw new Error(answer.reason);
    try {
      // What the race did: between the check and Pi's read, the name now leads outside.
      renameSync(swapped, join(base, "parked.txt"));
      symlinkSync(join(outside, "secret.txt"), swapped);
      expect(readFileSync(answer.path, "utf8")).toBe("INSIDE");
    } finally {
      closeSync(answer.fd);
      rmSync(swapped);
      rmSync(join(base, "parked.txt"));
    }
  });

  test("a folder in the path swapped for a link out between the check and the open is caught by where the opened file is", () => {
    const sub = join(folder, "moving");
    mkdirSync(sub);
    writeFileSync(join(sub, "secret.txt"), "INSIDE");
    // The check sees `moving/secret.txt` inside; just before the open, `moving` becomes a
    // link to the folder outside, which holds a `secret.txt` of its own with one name.
    const swapThenOpen = (real: string): number => {
      renameSync(sub, join(base, "parked"));
      symlinkSync(outside, sub);
      return openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    };
    try {
      const answer = checkedRead(
        "moving/secret.txt",
        folder,
        [folder],
        swapThenOpen,
      );
      expect(answer.ok ? "read" : answer.reason).toBe(
        "moving/secret.txt is not in your folder: this session reads only the files bit put there. Nothing was read.",
      );
    } finally {
      rmSync(sub);
      rmSync(join(base, "parked"), { recursive: true });
    }
  });

  test("a folder, a FIFO and a file that is gone are not read", () => {
    const fifo = join(folder, "proofs", "pipe");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    try {
      for (const path of ["proofs", ".", "proofs/pipe", "gone.md"]) {
        const answer = read(path);
        expect(answer.ok ? `read ${path}` : "refused").toBe("refused");
        if (!answer.ok) expect(answer.reason).toContain("Nothing was read");
      }
    } finally {
      rmSync(fifo);
    }
  });

  test("a read file is held open until its caller lets go", () => {
    const answer = read("report.md");
    if (!answer.ok) throw new Error(answer.reason);
    expect(isOpen(answer.fd)).toBe(true);
    closeSync(answer.fd);
    expect(isOpen(answer.fd)).toBe(false);
  });

  test("the file is checked on the descriptor that was opened, not on a second open of its name (Follow-ups J, R1-n1: R3)", () => {
    const name = join(folder, "proofs", "turn.txt");
    const moved = join(folder, "proofs", "turned.txt");
    writeFileSync(name, "CHECKED");
    // Opened, and then — before the checks — the name now holds a folder: a check that
    // opened or read the name again would see the folder; the descriptor is the file.
    const openThenSwap = (real: string): number => {
      const fd = openForRead(real);
      renameSync(name, moved);
      mkdirSync(name);
      return fd;
    };
    try {
      const answer = checkedRead(
        "proofs/turn.txt",
        folder,
        [folder],
        openThenSwap,
      );
      if (!answer.ok) throw new Error(answer.reason);
      try {
        expect(readFileSync(answer.path, "utf8")).toBe("CHECKED");
      } finally {
        closeSync(answer.fd);
      }
    } finally {
      rmSync(name, { recursive: true });
      rmSync(moved);
    }
  });

  test("every refusal after the open lets go of what it opened (Follow-ups J, R1-n1: R2)", () => {
    const hard = join(folder, "proofs", "hard2.txt");
    linkSync(join(outside, "secret.txt"), hard);
    const fifo = join(folder, "proofs", "pipe2");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const sub = join(folder, "moving2");
    mkdirSync(sub);
    writeFileSync(join(sub, "secret.txt"), "INSIDE");
    try {
      const refusals: [string, (real: string) => number][] = [
        ["proofs/hard2.txt", openForRead],
        ["proofs", openForRead],
        ["proofs/pipe2", openForRead],
        [
          "moving2/secret.txt",
          (real) => {
            renameSync(sub, join(base, "parked2"));
            symlinkSync(outside, sub);
            return openSync(real, constants.O_RDONLY);
          },
        ],
      ];
      for (const [path, open] of refusals) {
        const opened: number[] = [];
        const answer = checkedRead(path, folder, [folder], (real) => {
          const fd = open(real);
          opened.push(fd);
          return fd;
        });
        expect(answer.ok ? `read ${path}` : "refused").toBe("refused");
        expect(opened.length).toBe(1);
        expect(
          opened.map((fd) => `${path}: ${isOpen(fd) ? "held" : "let go"}`),
        ).toEqual([`${path}: let go`]);
      }
    } finally {
      rmSync(hard);
      rmSync(fifo);
      rmSync(sub);
      rmSync(join(base, "parked2"), { recursive: true });
    }
  });

  test("a name that is a link is not opened at all, even one leading inside: the open does not follow it (Follow-ups J, R1-n1: R1)", () => {
    const link = join(folder, "proofs", "inside-link.txt");
    symlinkSync(join(folder, "report.md"), link);
    try {
      let code = "opened";
      try {
        closeSync(openForRead(link));
      } catch (error) {
        code = String((error as { code?: unknown }).code);
      }
      expect(code).toBe("ELOOP");
      const fd = openForRead(join(folder, "report.md"));
      closeSync(fd);
    } finally {
      rmSync(link);
    }
  });

  test("a sibling folder whose name extends the folder's is not inside it (Follow-ups H review 1, R1-n3)", () => {
    const sibling = `${folder}-evil`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, "secret.txt"), "token");
    try {
      expect(read(join(sibling, "secret.txt")).ok).toBe(false);
      expect(read("../review-evil/secret.txt").ok).toBe(false);
    } finally {
      rmSync(sibling, { recursive: true });
    }
  });

  test("a path Pi would rewrite by its own rules is refused rather than guessed at: ~, @, file://, a Unicode space", () => {
    for (const path of [
      "~/.caido-mcp/tokens/x.json",
      "~",
      "@report.md",
      `file://${join(folder, "report.md")}`,
      "report .md",
      "",
      42,
      undefined,
    ]) {
      const answer = read(path);
      expect(answer.ok ? `read ${String(path)}` : "refused").toBe("refused");
    }
  });

  test("the folder's own name may be a link: its real path is compared", () => {
    const alias = join(base, "alias");
    symlinkSync(folder, alias);
    const answer = checkedRead("report.md", alias, [alias]);
    expect(answer.ok).toBe(true);
    if (answer.ok) closeSync(answer.fd);
    expect(checkedRead("../outside/secret.txt", alias, [alias]).ok).toBe(false);
  });

  test("with no folder named, nothing is read", () => {
    expect(checkedRead("report.md", folder, []).ok).toBe(false);
  });
});

describe("what a confined session may run (Follow-ups H)", () => {
  type Handler = (event: unknown, ctx: { cwd?: string }) => unknown;
  const handlers = new Map<string, Handler>();
  let active: string[] = [];
  const all = [
    { name: "read" },
    { name: "bash" },
    { name: "tool_search" },
    { name: "codemode" },
    {
      name: "mcp__proxy__get_request",
      annotations: { readOnlyHint: true },
    },
    {
      name: "mcp__proxy__send_request",
      annotations: { readOnlyHint: false },
    },
    // No hint: MCP's default, which is not read-only.
    { name: "mcp__proxy__mystery" },
    { name: "list_mcp_resources", annotations: { readOnlyHint: true } },
  ];
  const piWith = {
    registerTool: () => {},
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
    },
    getAllTools: () => all,
    getActiveTools: () => active,
    setActiveTools: (names: readonly string[]) => {
      active = [...names];
    },
  };
  const call = (toolName: string, input: Record<string, unknown> = {}) =>
    handlers.get("tool_call")?.({ toolName, input }, { cwd: tmpdir() }) as
      { block: true; reason: string } | undefined;

  afterEach(() => {
    handlers.clear();
    delete process.env.BIT_PI_CONFINE;
    delete (globalThis as { [CONFINE_KEPT]?: unknown })[CONFINE_KEPT];
  });

  test("bit's own tools, tool search and the MCP tools their server marks read-only run; a shell, codemode, a write-capable or unmarked MCP tool and Pi's resource tools are refused", () => {
    confine(
      piWith as never,
      { readRoots: [] },
      new Set(["bit_submit_verdict"]),
    );
    for (const runs of [
      "bit_submit_verdict",
      "tool_search",
      "mcp__proxy__get_request",
    ])
      expect(call(runs)).toBeUndefined();
    for (const refused of [
      "bash",
      "edit",
      "write",
      "codemode",
      "mcp__proxy__send_request",
      "mcp__proxy__mystery",
      "list_mcp_resources",
      "bit_not_registered",
      "read",
    ]) {
      const answer = call(refused, { path: "x" });
      expect(answer?.block ? "refused" : `ran ${refused}`).toBe("refused");
      expect(answer?.reason).toContain("Nothing was run");
    }
  });

  test("a read inside the folder runs and is pointed at the path that was checked; one outside is refused", () => {
    const folder = mkdtempSync(join(tmpdir(), "bit-pi-confine-read-"));
    try {
      writeFileSync(join(folder, "report.md"), "# report");
      confine(piWith as never, { readRoots: [folder] }, new Set());
      const input: Record<string, unknown> = { path: "report.md" };
      expect(
        handlers.get("tool_call")?.(
          { toolName: "read", toolCallId: "call-1", input },
          { cwd: folder },
        ),
      ).toBeUndefined();
      // Pointed at the file that was checked, held open until the call's result.
      expect(String(input.path)).toMatch(/^\/proc\/self\/fd\/\d+$/);
      const fd = Number(String(input.path).split("/").at(-1));
      expect(readFileSync(String(input.path), "utf8")).toBe("# report");
      handlers.get("tool_result")?.({ toolCallId: "call-1" }, {});
      expect(() => fstatSync(fd)).toThrow();
      // One whose result never came is let go of at the next turn.
      const again: Record<string, unknown> = { path: "report.md" };
      handlers.get("tool_call")?.(
        { toolName: "read", toolCallId: "call-2", input: again },
        { cwd: folder },
      );
      const stranded = Number(String(again.path).split("/").at(-1));
      expect(() => fstatSync(stranded)).not.toThrow();
      handlers.get("turn_start")?.({}, {});
      expect(() => fstatSync(stranded)).toThrow();
      const outside = handlers.get("tool_call")?.(
        { toolName: "read", input: { path: "/etc/hostname" } },
        { cwd: folder },
      ) as { block: true; reason: string } | undefined;
      expect(outside?.block).toBe(true);
      expect(outside?.reason).toContain("not in your folder");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("a second read under the same call id lets go of the first one's file (Follow-ups J, R1-n1: R6)", () => {
    const folder = mkdtempSync(join(tmpdir(), "bit-pi-confine-rekey-"));
    try {
      writeFileSync(join(folder, "report.md"), "# report");
      confine(piWith as never, { readRoots: [folder] }, new Set());
      const readUnder = (toolCallId: string): number => {
        const input: Record<string, unknown> = { path: "report.md" };
        handlers.get("tool_call")?.(
          { toolName: "read", toolCallId, input },
          { cwd: folder },
        );
        return Number(String(input.path).split("/").at(-1));
      };
      const first = readUnder("same");
      const second = readUnder("same");
      expect(second).not.toBe(first);
      expect(() => fstatSync(first)).toThrow();
      expect(() => fstatSync(second)).not.toThrow();
      handlers.get("tool_result")?.({ toolCallId: "same" }, {});
      expect(() => fstatSync(second)).toThrow();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("each turn's declared tools are narrowed to what would run", () => {
    active = all.map((tool) => tool.name).concat("bit_submit_verdict");
    confine(
      piWith as never,
      { readRoots: [] },
      new Set(["bit_submit_verdict"]),
    );
    handlers.get("turn_start")?.({}, {});
    expect(active.sort()).toEqual(
      ["bit_submit_verdict", "mcp__proxy__get_request", "tool_search"].sort(),
    );
  });

  test("a tool search names only the tools that would run: the rest are dropped from its text and details and taken off the active tools at once (Follow-ups M, item 6)", () => {
    confine(
      piWith as never,
      { readRoots: [] },
      new Set(["bit_submit_verdict"]),
    );
    // What Pi's tool_search answers after loading three matches into the active tools.
    active = [
      "bit_submit_verdict",
      "tool_search",
      "mcp__proxy__get_request",
      "mcp__proxy__send_request",
      "mcp__proxy__mystery",
    ];
    const searched = (loaded: readonly string[], extra = {}) => ({
      toolCallId: "search-1",
      toolName: "tool_search",
      input: { query: "proxy" },
      content: [
        {
          type: "text",
          text: `Loaded ${String(loaded.length)} tools. They are available from your next call:\n${loaded.map((name) => `- ${name}: does ${name}`).join("\n")}`,
        },
      ],
      details: { loaded },
      isError: false,
      ...extra,
    });
    const result = (event: unknown) =>
      handlers.get("tool_result")?.(event, {}) as
        | { content: { type: string; text: string }[]; details: unknown }
        | undefined;

    const narrowed = result(
      searched([
        "mcp__proxy__get_request",
        "mcp__proxy__send_request",
        "mcp__proxy__mystery",
      ]),
    );
    expect(narrowed?.content[0]?.text).toBe(
      "Loaded 1 tool. They are available from your next call:\n- mcp__proxy__get_request: does mcp__proxy__get_request",
    );
    expect(narrowed?.details).toEqual({ loaded: ["mcp__proxy__get_request"] });
    expect([...active].sort()).toEqual(
      ["bit_submit_verdict", "mcp__proxy__get_request", "tool_search"].sort(),
    );

    // Nothing kept reads as Pi's own answer to a search that matched nothing.
    const none = result(searched(["mcp__proxy__send_request"]));
    expect(none?.content[0]?.text).toBe("No matching tools found.");
    expect(none?.details).toEqual({ loaded: [] });

    // Everything kept, a search that found nothing, a failed search and another tool's
    // result are left as Pi wrote them.
    expect(result(searched(["mcp__proxy__get_request"]))).toBeUndefined();
    expect(result(searched([]))).toBeUndefined();
    expect(
      result(searched(["mcp__proxy__send_request"], { isError: true })),
    ).toBeUndefined();
    expect(
      result({
        ...searched(["mcp__proxy__send_request"]),
        toolName: "mcp__proxy__get_request",
      }),
    ).toBeUndefined();
  });

  test("each request to the model is narrowed too, for a tool registered after the turn began: a registered tool that would be refused is taken out, in each provider's shape; a name Pi did not register is left; nothing to take out sends it as it was", () => {
    confine(
      piWith as never,
      { readRoots: [] },
      new Set(["bit_submit_verdict"]),
    );
    const narrow = (payload: unknown) =>
      handlers.get("before_provider_request")?.({ payload }, {});
    // Chat Completions (z.ai, OpenAI-compatible): `function.name`.
    const completions = {
      model: "glm",
      tools: [
        { type: "function", function: { name: "bit_submit_verdict" } },
        { type: "function", function: { name: "mcp__proxy__get_request" } },
        { type: "function", function: { name: "mcp__proxy__send_request" } },
        { type: "function", function: { name: "bash" } },
        { type: "function", function: { name: "tool_search" } },
      ],
    };
    expect(
      JSON.stringify(
        (narrow(completions) as typeof completions).tools.map(
          (tool) => tool.function.name,
        ),
      ),
    ).toBe(
      JSON.stringify([
        "bit_submit_verdict",
        "mcp__proxy__get_request",
        "tool_search",
      ]),
    );
    expect((narrow(completions) as typeof completions).model).toBe("glm");
    // Anthropic and OpenAI Responses: `name`. A provider's own spelling, unregistered, stays.
    const named = {
      tools: [
        { name: "mcp__proxy__mystery" },
        { name: "Read" },
        { name: "mcp__proxy__get_request" },
      ],
    };
    expect(
      JSON.stringify(
        (narrow(named) as typeof named).tools.map((tool) => tool.name),
      ),
    ).toBe(JSON.stringify(["Read", "mcp__proxy__get_request"]));
    // Gemini: declarations inside one entry.
    const gemini = {
      tools: [
        {
          functionDeclarations: [
            { name: "codemode" },
            { name: "mcp__proxy__get_request" },
          ],
        },
      ],
    };
    expect(JSON.stringify(narrow(gemini))).toBe(
      JSON.stringify({
        tools: [
          { functionDeclarations: [{ name: "mcp__proxy__get_request" }] },
        ],
      }),
    );
    // Nothing refused, no tool list, not an object: Pi sends it unchanged.
    expect(
      narrow({ tools: [{ name: "mcp__proxy__get_request" }] }),
    ).toBeUndefined();
    expect(narrow({ messages: [] })).toBeUndefined();
    expect(narrow("raw")).toBeUndefined();
  });

  test("BIT_PI_CONFINE makes the extension hold the session, before its bit tools load; an unreadable value is still confined, with nothing to read", async () => {
    expect(confinementOf(undefined)).toBeUndefined();
    expect(confinementOf('{"readRoots":["/a","rel",3]}')).toEqual({
      readRoots: ["/a"],
    });
    expect(confinementOf("not json")).toEqual({ readRoots: [] });
    process.env.BIT_PI_CONFINE = JSON.stringify({ readRoots: [] });
    // No endpoint at all: the gate is still installed.
    await bitTools(piWith as never);
    expect(call("bash")?.block).toBe(true);
    // Taken out once read, so the shells and servers Pi starts do not inherit it.
    expect(process.env.BIT_PI_CONFINE).toBeUndefined();
  });

  test("a full session (no BIT_PI_CONFINE) installs no gate", async () => {
    await bitTools(piWith as never);
    expect(handlers.size).toBe(0);
  });
});
