import { describe, expect, test } from "bun:test";
import { parseHttpCapture } from "@bit/contracts";

/** `kind: text` for each part: what the page shows, in order. */
const parts = (content: string) =>
  parseHttpCapture(content)?.parts.map((each) => `${each.kind}: ${each.text}`);
const head = (content: string) => {
  const capture = parseHttpCapture(content);
  return capture === undefined
    ? undefined
    : [capture.method, capture.path, capture.status];
};

const REQUEST = "GET /api/notes/201 HTTP/1.1\r\nHost: a.test\r\n\r\n";
const RESPONSE = 'HTTP/1.0 200 OK\r\nServer: x\r\n\r\n{"owner": "bob"}';

describe("a proof file read as one HTTP exchange (A14 P1)", () => {
  test("a bare capture: the request and the response apart, bodies kept", () => {
    expect(head(REQUEST + RESPONSE)).toEqual(["GET", "/api/notes/201", 200]);
    expect(parts(REQUEST + RESPONSE)).toEqual([
      "request: GET /api/notes/201 HTTP/1.1\nHost: a.test",
      'response: HTTP/1.0 200 OK\nServer: x\n\n{"owner": "bob"}',
    ]);
    expect(
      parts(`POST /login HTTP/2\nHost: a\n\n{"user":"alice"}\n\n${RESPONSE}`),
    ).toEqual([
      'request: POST /login HTTP/2\nHost: a\n\n{"user":"alice"}',
      'response: HTTP/1.0 200 OK\nServer: x\n\n{"owner": "bob"}',
    ]);
  });

  test("a request alone, a response alone: only what is there is said", () => {
    expect(head(REQUEST)).toEqual(["GET", "/api/notes/201", null]);
    expect(head(RESPONSE)).toEqual([null, null, 200]);
  });

  test("under a worker's rules: the rules stay, as text in their place", () => {
    expect(
      parts(
        `=== Caido request 8 (alice) ===\n${REQUEST}\n=== Caido response 8 ===\n${RESPONSE}\n`,
      ),
    ).toEqual([
      "text: === Caido request 8 (alice) ===",
      "request: GET /api/notes/201 HTTP/1.1\nHost: a.test",
      "text: === Caido response 8 ===",
      'response: HTTP/1.0 200 OK\nServer: x\n\n{"owner": "bob"}',
    ]);
  });

  test("Markdown: the blocks end at their fences, and the prose around them is kept", () => {
    expect(
      parts(
        [
          "# Proof 2",
          "",
          "## Request (as stored)",
          "```http",
          REQUEST,
          "```",
          "The token is alice's.",
          "## Response",
          "```http",
          RESPONSE,
          "```",
          "",
          "## What this shows",
          "bob's note",
        ].join("\n"),
      ),
    ).toEqual([
      "text: # Proof 2\n\n## Request (as stored)",
      "request: GET /api/notes/201 HTTP/1.1\nHost: a.test",
      "text: The token is alice's.\n## Response",
      'response: HTTP/1.0 200 OK\nServer: x\n\n{"owner": "bob"}',
      "text: ## What this shows\nbob's note",
    ]);
  });

  test("a request body's last line that names a response is not a heading", () => {
    expect(
      parts(
        `POST /x HTTP/1.1\n\n{"want":"response"}\n\nHTTP/1.1 204 No Content`,
      )?.[0],
    ).toBe('request: POST /x HTTP/1.1\n\n{"want":"response"}');
  });

  test("a status is only the request's own: a response heading that is not directly over the status line is no exchange (R1-L1)", () => {
    expect(
      parseHttpCapture(
        `${REQUEST}=== Response ===\n{"owner": "bob"}\n\n=== Response 2 ===\nHTTP/1.1 401 Unauthorized`,
      ),
    ).toBeUndefined();
    // Headings, fences and blank lines alone between them are one heading of it.
    const nested = `${REQUEST}## Response\n\n=== response 8 ===\n\`\`\`http\n${RESPONSE}\n\`\`\``;
    expect(head(nested)).toEqual(["GET", "/api/notes/201", 200]);
    expect(parts(nested)?.slice(0, 2)).toEqual([
      "request: GET /api/notes/201 HTTP/1.1\nHost: a.test",
      "text: ## Response\n\n=== response 8 ===",
    ]);
  });

  test("a response with no status line does not stand in the request (R1-L3)", () => {
    const file = `${REQUEST}=== Response (200) ===\n{"owner": "bob"}`;
    expect(head(file)).toEqual(["GET", "/api/notes/201", null]);
    expect(parts(file)).toEqual([
      "request: GET /api/notes/201 HTTP/1.1\nHost: a.test",
      'text: === Response (200) ===\n{"owner": "bob"}',
    ]);
    // A form field of that name is the body, not a heading.
    expect(parts("POST /x HTTP/1.1\n\nresponse=yes&a=1")).toEqual([
      "request: POST /x HTTP/1.1\n\nresponse=yes&a=1",
    ]);
  });

  test("no guess: two exchanges, two responses, a response first, prose or a bare body is no exchange", () => {
    for (const content of [
      REQUEST + RESPONSE + "\n" + REQUEST + RESPONSE,
      `# P1\n${RESPONSE}\n# A1\nHTTP/1.0 404 Not Found`,
      `${RESPONSE}\n\n${REQUEST}`,
      "[caido 36] (P1) GET /api/notes/201 -> 200",
      "Logged in as alice, GET /api/notes/201 HTTP/1.1 answered 200.",
      '{"status": 200}',
      "",
    ])
      expect(parseHttpCapture(content)).toBeUndefined();
  });
});
