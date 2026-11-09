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

  test("the dock opening in the composer's place does not move the log", () => {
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
    expect(target.querySelector(".dock-stand-in") !== null).toBe(true);
    expect(box.scrollTop).toBe(before);
    expect(geometry.top).toBe(before);
    // The log's bottom padding is the resting height, unchanged by the dock.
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
