/**
 * Whether a provider's safety filter stopped an answer (round fallback1): **the one place
 * that says so**, for both drivers. What a stop looks like was measured with local servers
 * that replay one, never with a real provider's filter
 * (`bit_evidence/pi-filter-stops`, `bit_evidence/fallback1/frames`).
 *
 * An agent that declines something in its own words is not a stop: it looks like any other
 * answer, on both harnesses, and only an agent that reads it can tell.
 *
 * The words are the provider's or the harness's, and are untrusted text.
 */

/** The longest reason kept: one sentence or two, not a help page. */
export const SAFETY_STOP_WORDS_MAX = 400;

const wordsOf = (text: string): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= SAFETY_STOP_WORDS_MAX
    ? line
    : `${line.slice(0, SAFETY_STOP_WORDS_MAX - 1).trimEnd()}…`;
};

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/* ── Claude Code ─────────────────────────────────────────────────────────── */

/** `stop_details` of a refusal: why, and its category in brackets when it names one. */
const refusalWords = (details: unknown): string | undefined => {
  const { explanation, category } = (details ?? {}) as {
    readonly explanation?: unknown;
    readonly category?: unknown;
  };
  if (isText(explanation))
    return wordsOf(
      isText(category) ? `${explanation} (${category})` : explanation,
    );
  return isText(category) ? wordsOf(`category ${category}`) : undefined;
};

/** What a Claude Code message, live or stored, says of a stop: `stop_reason: "refusal"`. */
export const claudeCodeMessageStop = (message: unknown): string | undefined => {
  const { stop_reason, stop_details, content } = (message ?? {}) as {
    readonly stop_reason?: unknown;
    readonly stop_details?: unknown;
    readonly content?: unknown;
  };
  if (stop_reason !== "refusal") return undefined;
  const said = Array.isArray(content)
    ? content
        .flatMap((block: unknown) => {
          const { type, text } = (block ?? {}) as {
            readonly type?: unknown;
            readonly text?: unknown;
          };
          return type === "text" && isText(text) ? [text] : [];
        })
        .join(" ")
    : "";
  return (
    refusalWords(stop_details) ??
    (said === "" ? CLAUDE_CODE_STOP_WORDS : wordsOf(said))
  );
};

/** What is said when the CLI marks a stop and gives no reason with it. */
const CLAUDE_CODE_STOP_WORDS = "a safety classifier stopped the answer";

/**
 * Reads one Claude Code session's stops off its frames.
 *
 * The CLI does not end a turn at the first stop. It says so (`system/informational`), asks
 * its model once more under a `user` frame marked `refusal_retry`, then on another model of
 * its own (`system/model_refusal_fallback`), and only then ends with an `assistant` message
 * whose `stop_reason` is `refusal`. So a turn whose `result` is a `success` may hold stops,
 * and each is read from the frame that marks it. A `result` that counts more than were read
 * (`safety_stops`) says there was one this build does not know the frame of.
 *
 * **A sub-agent's stop is not the session's.** It reads as a failed call to its caller, who
 * goes on. The CLI adds it to the same count, mostly with no frame of its own, so the count
 * says nothing once a sub-agent ran: the main agent's own stops have their frames.
 *
 * The first stop's category comes on the raw stream alone, which bit asks for only in a
 * chat; its words here are the CLI's own notice.
 */
export class ClaudeCodeStops {
  private notice: string | undefined;
  private seen = 0;
  private seenThisTurn = 0;
  /** A sub-agent ran: the result's count holds its stops too, and does not say whose. */
  private delegated = false;

  read(frame: unknown): string | undefined {
    const message = (frame ?? {}) as Readonly<Record<string, unknown>>;
    // A sub-agent's stop is its caller's to deal with: it reads as a failed call.
    if (isText(message.parent_tool_use_id)) return undefined;
    switch (message.type) {
      case "system":
        if (message.subtype === "informational") {
          this.notice = isText(message.content)
            ? wordsOf(message.content)
            : undefined;
          return undefined;
        }
        if (message.subtype === "task_started") this.delegated = true;
        return message.subtype === "model_refusal_fallback" &&
          message.scope !== "local"
          ? this.stop(
              refusalWords({
                explanation: message.api_refusal_explanation,
                category: message.api_refusal_category,
              }) ??
                (isText(message.content)
                  ? wordsOf(message.content)
                  : CLAUDE_CODE_STOP_WORDS),
            )
          : undefined;
      case "user":
        return message.refusal_retry === true
          ? this.stop(this.notice ?? CLAUDE_CODE_STOP_WORDS)
          : undefined;
      case "assistant": {
        const words = claudeCodeMessageStop(message.message);
        return words === undefined ? undefined : this.stop(words);
      }
      case "result": {
        const counted =
          typeof message.safety_stops === "number" ? message.safety_stops : 0;
        const missed =
          (counted > this.seen && !this.delegated) ||
          (message.stop_reason === "refusal" && this.seenThisTurn === 0);
        const words = missed
          ? this.stop(this.notice ?? CLAUDE_CODE_STOP_WORDS)
          : undefined;
        this.seen = Math.max(this.seen, counted);
        this.seenThisTurn = 0;
        this.notice = undefined;
        return words;
      }
      default:
        return undefined;
    }
  }

  private stop(words: string): string {
    this.seen += 1;
    this.seenThisTurn += 1;
    return words;
  }
}

/* ── Pi ──────────────────────────────────────────────────────────────────── */

/** The provider's own stop word, where Pi keeps it. */
const PI_RAW_STOPS = /(?:^|\.)(?:refusal|sensitive|content_filter)$/u;
/**
 * What Pi's error text says when the provider's word is not kept: OpenAI's code or its
 * sentence, a filter's finish reason, z.ai's code 1301, and Pi's own for a Claude refusal
 * with no explanation. Never the bare word "sensitive", which an ordinary error can hold.
 */
const PI_STOP_TEXT =
  /cyber_policy|content_filter|finish_reason:\s*sensitive\b|code["']?\s*[:=]\s*["']?1301\b|flagged for possible cybersecurity risk|the model refused to complete the request/iu;

/** What an assistant message of Pi's says of a stop. Pi does not retry one. */
export const piMessageStop = (message: {
  readonly stopReason: string;
  readonly rawStopReason?: string | undefined;
  readonly errorMessage?: string | undefined;
}): string | undefined => {
  if (message.stopReason !== "error") return undefined;
  const said = message.errorMessage ?? "";
  const raw = message.rawStopReason ?? "";
  if (!PI_RAW_STOPS.test(raw) && !PI_STOP_TEXT.test(said)) return undefined;
  return wordsOf(said === "" ? raw : withoutEnvelope(said));
};

/** `OpenAI API error (400): {"message":"…"}` as its message: what an operator reads. */
const withoutEnvelope = (said: string): string => {
  const from = said.indexOf("{");
  if (from < 0) return said;
  try {
    const body: unknown = JSON.parse(said.slice(from));
    const message =
      typeof body === "object" && body !== null && "message" in body
        ? body.message
        : undefined;
    return isText(message) ? message : said;
  } catch {
    return said;
  }
};

/* ── Quota ───────────────────────────────────────────────────────────────── */

const QUOTA_TEXT =
  /\b429\b|rate[ _-]?limit|\bquota\b|usage limit|hit your .{0,40}limit|insufficient[ _](?:balance|credits?|quota)|credit balance|billing|code["']?\s*[:=]\s*["']?(?:1113|1302|1308|1310)\b/iu;

/**
 * Whether a session's last error reads as a spent quota or a rate limit. Only for the words
 * a fallback main agent reads of its main agent: nothing else is decided by it.
 */
export const saysQuotaSpent = (error: string): boolean =>
  QUOTA_TEXT.test(error);
