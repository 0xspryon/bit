/**
 * The one line a role that reads the proxy is told about finding its tools (Follow-ups F, A).
 *
 * Claude Code lists MCP tools such as the proxy's by name only, behind its tool search, until
 * they are searched for. A woken worker read Caido as gone (F6c review 2, R2-L1), and a Haiku
 * report triager answered couldnt_check / proxy_unreachable after 9 s — "the caido read tools
 * are not loaded in this session" — without ever searching for them (ST5b F1). Pi lists them
 * outright, so the line is harness-neutral: "if you have one".
 *
 * Browser-safe.
 */
export const PROXY_TOOLS_LOOKUP = `If the proxy's tools are not in your tool list, look them up with your tool search, if
you have one, before you decide they are missing: some harnesses list tools by name only
until they are searched for.`;
