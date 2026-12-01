/**
 * bit's own settings, which an agent's environment does not carry.
 *
 * Every variable this server configures itself from (`@bit/env`'s catalogue, which
 * `turbo.json`'s `dev` pass-through list is tested against) names something about *this* process — where its fleet lives, the
 * port it serves, which harness it defaults to, its browser password — and means nothing
 * to an agent. A Claude Code CLI inherited all of them, and through it so did every shell
 * command the model ran and every MCP server of the operator's the CLI started: `env` in a
 * session printed `HUNT_ROOT`, `WORKSPACE_ROOT`, `PORT` and `HARNESS` (final review,
 * 2026-11-06). `PORT` in particular is a name other programs read as their own.
 *
 * **A denylist, not an allowlist**, and deliberately. The Claude Code CLI is the operator's
 * agent, run "as
 * if I launched it" (the plan's "Policy gate removed" entry): it authenticates from
 * whatever the operator exports (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, a Bedrock
 * or Vertex set, `ANTHROPIC_BASE_URL`, `CLAUDE_CONFIG_DIR`), and the operator's MCP servers
 * it starts read their own tokens the same way. An allowlist would break both silently, so
 * this takes out bit's names and leaves the rest as the operator's shell had it. Pi's
 * environment is built from this one (`piEnvironment`), and a test keeps both free of every
 * bit setting.
 *
 * `BIT_PASSWORD` is also deleted from this process's own environment at startup (`@bit/env`
 * deletes every `secret` entry as it reads it); it is on this list as well, so the scrub
 * does not depend on that having run first.
 *
 * ## The one thing bit adds: the proxy MCP shows session headers
 *
 * bit registers no proxy MCP for any role — a worker's and a triager's are the operator's
 * own registrations, started by the harness, and "the operator's MCP servers it starts read
 * their own tokens the same way": from this environment. That is the one route by which a
 * setting reaches a worker's proxy MCP and a triager's alike, on Claude Code and on Pi, so
 * it is where {@link PROXY_MCP_ENVIRONMENT} goes.
 *
 * Why bit sets it at all, when it otherwise knows nothing of the proxy
 * (`evidence-citations/decisions.md`: "The Caido MCP always runs with
 * `CAIDO_ALLOW_SENSITIVE_HEADERS=1`"; session cookies in agent transcripts are accepted).
 * Left to each registration, the triager's was the one that missed it, and F4 review 1
 * measured what that costs: the **same false claim** — a caller's own read presented as
 * another account's — was ruled *valid* by a triager that saw `Authorization` redacted and
 * *dismissed*, naming the token, by one that saw it. A triager that cannot tell whose
 * session sent a request cannot settle an access-control claim.
 *
 * It is a default, not an override: a value the operator exports themselves is kept, and a
 * registration's own `env` block is applied by the harness on top of this environment, so
 * either still wins. A proxy MCP bit's harness does not start — one served over HTTP by a
 * process of the operator's — never sees this and must set it itself.
 */
import { BIT_ONLY_NAMES } from "@bit/env";

/**
 * The variables bit reads its own configuration from: the catalogue's `bitOnly` names,
 * derived rather than kept by hand, so a variable added to the catalogue is scrubbed with
 * no edit here.
 *
 * `TARGET_ID` used to be on the hand-kept list after nothing read it any more (it went
 * with the last pinned store); it is not in the catalogue, so it is not scrubbed. Nothing
 * of bit's reads it, so an operator's stale export of it means nothing to bit or an agent.
 */
export const BIT_ENVIRONMENT: readonly string[] = BIT_ONLY_NAMES;

/**
 * What every agent's environment carries for the proxy's MCP server, unless the operator's
 * own environment already says (F4 review 1, L2). Named for the proxy bit is run with
 * today, as a citation's `caido_id` is; another proxy's MCP server ignores it.
 */
export const PROXY_MCP_ENVIRONMENT: Readonly<Record<string, string>> = {
  CAIDO_ALLOW_SENSITIVE_HEADERS: "1",
};

/**
 * `environment` without {@link BIT_ENVIRONMENT}'s names, with
 * {@link PROXY_MCP_ENVIRONMENT} where the operator set no value of their own; everything
 * else as it was.
 */
export const agentEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> => {
  const scrubbed: Record<string, string | undefined> = { ...environment };
  for (const name of BIT_ENVIRONMENT) delete scrubbed[name];
  for (const [name, value] of Object.entries(PROXY_MCP_ENVIRONMENT))
    scrubbed[name] ??= value;
  return scrubbed;
};
