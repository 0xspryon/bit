/**
 * Goal-loop slice 6a: the goal chat's floating composer (A9 H2c/H2d) and the dock's
 * Critical action tag (H2).
 *
 * happy-dom does no layout, so the log is given geometry by hand, as `chatFollow.test.ts`
 * does. Strings, numbers and booleans only, never `toEqual` on a node.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { flushSync, mount, unmount } from "svelte";

import type { LiveItem, PendingQuestion } from "@bit/contracts";

import QuestionDock from "../../src/lib/components/QuestionDock.svelte";

const { default: FloatingChat } =
  await import("./fixtures/FloatingChat.svelte");

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const each of cleanups) each();
  cleanups = [];
});

const reply = (n: number): LiveItem => ({
  _tag: "item",
  id: `activity:${String(n)}`,
  origin: "activity",
  sequence: null,
  at: 1_793_000_000_000 + n,
  attemptId: null,
  roundId: null,
  goalId: "goal_1",
  importId: null,
  kind: "turn.reply",
  headline: "Reply",
  body: `Reply ${String(n)}`,
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
});

const floating = () => {
  const target = document.body.appendChild(document.createElement("div"));
  const chat = mount(FloatingChat, { target });
  cleanups.push(() => {
    void unmount(chat);
    target.remove();
  });
  flushSync();
  const box = target.querySelector("ol.groups");
  if (!(box instanceof HTMLElement)) throw new Error("no scroll box");
  const geometry = { content: 1_000, top: 0 };
  const client = 400;
  Object.defineProperty(box, "scrollHeight", { get: () => geometry.content });
  Object.defineProperty(box, "clientHeight", { get: () => client });
  Object.defineProperty(box, "scrollTop", {
    get: () => geometry.top,
    set: (value: number) => {
      geometry.top = Math.max(0, Math.min(value, geometry.content - client));
    },
  });
  const short = () => geometry.content - geometry.top - client;
  return { chat, target, box, geometry, short };
};

describe("the floating composer (A9 H2c/H2d)", () => {
  test("the composer sits over the log, inside its stage, and the footnote above it", () => {
    const { target } = floating();
    const stage = target.querySelector(".floating-stage");
    expect(stage?.querySelector("ol.groups") !== null).toBe(true);
    expect(stage?.querySelector(".floating-composer #box") !== null).toBe(true);
    // The footnote is before the log, not under the floating box.
    const order = [...(target.querySelector("section.chat")?.children ?? [])]
      .map((child) => child.className.split(" ")[0])
      .join(",");
    expect(order.indexOf("footnote")).toBeLessThan(order.indexOf("stage"));
  });

  test("scrolled up, a new message leaves the view where it is and ↓ Latest brings it back", () => {
    const { chat, target, box, geometry, short } = floating();
    chat.write([reply(1)]);
    flushSync();
    expect(short()).toBe(0);
    expect(target.querySelector("button.latest")).toBeNull();

    // The reader scrolls up: the view is theirs.
    box.scrollTop = geometry.top - 300;
    box.dispatchEvent(new Event("scroll"));
    flushSync();
    expect(target.querySelector("button.latest")?.textContent?.trim()).toBe(
      "↓ Latest",
    );
    geometry.content += 200;
    chat.write([reply(1), reply(2)]);
    flushSync();
    expect(short()).toBe(500);

    // ↓ Latest: to the newest message, following again, with focus in the box (fix 1).
    (target.querySelector("button.latest") as HTMLButtonElement).click();
    flushSync();
    expect(short()).toBe(0);
    expect(document.activeElement?.id).toBe("box");
    expect(target.querySelector("button.latest")).toBeNull();
    geometry.content += 100;
    chat.write([reply(1), reply(2), reply(3)]);
    flushSync();
    expect(short()).toBe(0);
  });

  test("the dock opening in the composer's place leaves a scrolled-up view where it is", () => {
    const { chat, target, box, geometry } = floating();
    chat.write([reply(1), reply(2)]);
    flushSync();
    box.scrollTop = 250;
    box.dispatchEvent(new Event("scroll"));
    const before = box.scrollTop;
    const padding = (
      target.querySelector(".floating-stage") as HTMLElement
    ).style.getPropertyValue("--rest");
    chat.setDock(true);
    flushSync();
    expect(
      target.querySelector(".floating-composer .question-dock") !== null,
    ).toBe(true);
    expect(box.scrollTop).toBe(before);
    expect(geometry.top).toBe(before);
    // Measured by the box's own height; happy-dom reports 0 for both, so it is unchanged
    // here. `chatFloating.test.ts` drives a dock taller than the box (bug-forge 4).
    expect(
      (
        target.querySelector(".floating-stage") as HTMLElement
      ).style.getPropertyValue("--rest"),
    ).toBe(padding);
  });
});

describe("a critical action in the dock (A9 H2)", () => {
  test("it is tagged Critical action, and its question keeps its lines", () => {
    const pending: PendingQuestion = {
      questionId: "cra_1",
      harnessSessionId: "ses_goal",
      fields: [
        {
          key: "critical_action",
          header: "Critical action",
          question:
            "Send this message to Worker 2?\n\n“Change the memo.”\n\nIt writes to another account.",
          kind: "one",
          options: [
            { label: "Approve once", description: "Send this one message." },
            { label: "Read-only instead", description: "Nothing is sent." },
            { label: "Deny", description: "No message is sent." },
          ],
          custom: true,
          required: true,
        },
      ],
      askedAt: 1,
      answerability: "live",
      tag: "critical",
      attemptId: null,
      roundId: null,
      goalId: "goal_1",
      importId: null,
    };
    const target = document.body.appendChild(document.createElement("div"));
    const dock = mount(QuestionDock, {
      target,
      props: {
        question: {
          pending,
          asker: "The goal agent",
          busy: false,
          answer: () => {},
        },
      },
    });
    cleanups.push(() => {
      void unmount(dock);
      target.remove();
    });
    flushSync();
    expect(target.querySelector(".tag.critical")?.textContent?.trim()).toBe(
      "Critical action",
    );
    expect(target.querySelector(".title.lines") !== null).toBe(true);
    const labels = [...target.querySelectorAll(".current label")].map((label) =>
      (label.textContent ?? "").replace(/\s+/gu, " ").trim(),
    );
    expect(labels.some((label) => label.includes("Approve once"))).toBe(true);
    expect(labels.some((label) => label.includes("Read-only instead"))).toBe(
      true,
    );
  });
});

/* ── Slice 6a fix 2 ─────────────────────────────────────────────────────────── */

const criticalPending = (
  questionId: string,
  message = "“Change the memo.”",
): PendingQuestion => ({
  questionId,
  harnessSessionId: "ses_goal",
  fields: [
    {
      key: "critical_action",
      header: "Critical action",
      question: `Send this message to Worker 2?\n\n${message}\n\nIt writes to another account.`,
      kind: "one",
      options: [
        { label: "Approve once", description: "Send this one message." },
        { label: "Read-only instead", description: "Nothing is sent." },
        { label: "Deny", description: "No message is sent." },
      ],
      custom: true,
      required: true,
    },
  ],
  askedAt: 1,
  answerability: "live",
  tag: "critical",
  attemptId: null,
  roundId: null,
  goalId: "goal_1",
  importId: null,
});

const docked = (pending: PendingQuestion) => {
  const sent: string[] = [];
  const target = document.body.appendChild(document.createElement("div"));
  const dock = mount(QuestionDock, {
    target,
    props: {
      question: {
        pending,
        asker: "The goal agent",
        busy: false,
        answer: (answers) => {
          sent.push(JSON.stringify(answers));
        },
      },
    },
  });
  const close = () => {
    void unmount(dock);
    target.remove();
  };
  cleanups.push(close);
  flushSync();
  const send = () =>
    [...target.querySelectorAll<HTMLButtonElement>("button.primary")].at(-1);
  const checked = () =>
    [...target.querySelectorAll<HTMLInputElement>(".current input")]
      .filter((input) => input.checked)
      .map((input) => input.dataset["option"] ?? input.type);
  return { target, sent, close, send, checked };
};

describe("a critical action asked again with the same words (fix 2, F3)", () => {
  test("opens with nothing chosen, Send disabled, and Enter alone sends nothing", () => {
    const first = docked(criticalPending("cra_1"));
    (
      first.target.querySelector(
        '.current input[data-option="0"]',
      ) as HTMLInputElement
    ).click();
    flushSync();
    expect(first.checked()).toEqual(["0"]);
    first.send()?.click();
    flushSync();
    expect(first.sent).toEqual(['{"critical_action":["Approve once"]}']);
    first.close();

    // The same words, a new action: nothing carried over from the first.
    const second = docked(criticalPending("cra_2"));
    expect(second.checked()).toEqual([]);
    expect(second.send()?.disabled).toBe(true);
    second.target
      .querySelector(".dock, section, [tabindex='-1']")
      ?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    flushSync();
    expect(second.sent).toEqual([]);
  });

  test("a choice made and left unsent is not waiting on the next critical action either", () => {
    const first = docked(criticalPending("cra_3"));
    (
      first.target.querySelector(
        '.current input[data-option="0"]',
      ) as HTMLInputElement
    ).click();
    flushSync();
    first.close();
    // The same action drawn again (a reload), and a new one with the same words.
    for (const id of ["cra_3", "cra_4"]) {
      const again = docked(criticalPending(id));
      expect(again.checked()).toEqual([]);
      expect(again.send()?.disabled).toBe(true);
      again.close();
    }
  });
});

describe("a long critical message (fix 2)", () => {
  test("its quote is capped with Show all, and the reason and the choices follow it", () => {
    const long = `“${"A very long instruction line. ".repeat(50)}”`;
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    // happy-dom does no layout: a capped quote reports more than it shows.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("quoted") ? 600 : 0;
      },
    });
    try {
      const { target } = docked(criticalPending("cra_long", long));
      const quote = target.querySelector(".title .quoted");
      expect(quote?.className.includes("clamped")).toBe(true);
      expect(quote?.textContent?.trim()).toBe(long);
      expect(target.querySelector(".title .lead")?.textContent?.trim()).toBe(
        "Send this message to Worker 2?",
      );
      expect(target.querySelector(".title .why")?.textContent?.trim()).toBe(
        "It writes to another account.",
      );
      const toggle = target.querySelector<HTMLButtonElement>("button.show-all");
      expect(toggle?.textContent?.trim()).toBe("Show all");
      toggle?.click();
      flushSync();
      expect(
        target.querySelector(".title .quoted")?.className.includes("clamped"),
      ).toBe(false);
      expect(
        target.querySelector("button.show-all")?.getAttribute("aria-expanded"),
      ).toBe("true");
    } finally {
      if (descriptor !== undefined)
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollHeight",
          descriptor,
        );
      else
        delete (HTMLElement.prototype as { scrollHeight?: number })
          .scrollHeight;
    }
  });
});

describe("a docked question over the log (fix 2; bug-forge 4)", () => {
  test("marks the chat docked, and keeps ↓ Latest: the log runs on above the dock", () => {
    const { chat, target, box, geometry } = floating();
    chat.write([reply(1), reply(2)]);
    flushSync();
    box.scrollTop = geometry.top - 300;
    box.dispatchEvent(new Event("scroll"));
    flushSync();
    expect(target.querySelector("button.latest") !== null).toBe(true);
    const section = target.querySelector("section.chat");
    expect(section?.classList.contains("docked")).toBe(false);
    chat.setDock(true);
    flushSync();
    expect(section?.classList.contains("docked")).toBe(true);
    expect(target.querySelector("button.latest") !== null).toBe(true);
    chat.setDock(false);
    flushSync();
    expect(section?.classList.contains("docked")).toBe(false);
    expect(target.querySelector("button.latest") !== null).toBe(true);
  });
});

describe("a question a Stop withdrew, offered back from the transcript (fix 3)", () => {
  const agentQuestion = (
    questionId: string,
    answerability: PendingQuestion["answerability"],
  ): PendingQuestion => {
    // Not a critical action: the same question without its tag.
    const plain: PendingQuestion = { ...criticalPending(questionId) };
    delete (plain as { tag?: unknown }).tag;
    return {
      ...plain,
      answerability,
      fields: [
        {
          key: "which",
          header: "Scope",
          question: "Which account should the worker read first?",
          kind: "one",
          options: [
            { label: "Account A", description: null },
            { label: "Account B", description: null },
          ],
          custom: false,
          required: true,
        },
      ],
    };
  };

  const mountAgentDock = (pending: PendingQuestion) => {
    const target = document.body.appendChild(document.createElement("div"));
    const dock = mount(QuestionDock, {
      target,
      props: {
        question: {
          pending,
          asker: "The goal agent",
          busy: false,
          answer: () => {},
          sendAsMessage: () => {},
        },
      },
    });
    const close = () => {
      void unmount(dock);
      target.remove();
    };
    cleanups.push(close);
    flushSync();
    const checked = () =>
      [...target.querySelectorAll<HTMLInputElement>(".current input")]
        .filter((input) => input.checked)
        .map((input) => input.dataset["option"] ?? "");
    return { target, close, checked };
  };

  test("its transcript copy (call:<id>) opens with the choice left on the live question", () => {
    const live = mountAgentDock(agentQuestion("q_live_1", "live"));
    (
      live.target.querySelector(
        '.current input[data-option="1"]',
      ) as HTMLInputElement
    ).click();
    flushSync();
    live.close();
    // The Stop withdrew the request; the replay offers its copy under the tool call's id.
    const copy = mountAgentDock(agentQuestion("call:toolu_1", "message"));
    expect(copy.checked()).toEqual(["1"]);
    copy.close();
    // Another live question with the same words is a new question: nothing carried over.
    const again = mountAgentDock(agentQuestion("q_live_2", "live"));
    expect(again.checked()).toEqual([]);
  });
});
