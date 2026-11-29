/**
 * The floating composer: the log fills the space and runs under the box, its bottom padding
 * the box's resting height; scrolled up, "↓ Latest" brings the newest message back with
 * focus in the box; a docked question sets the padding to its own height, so the end of
 * the transcript scrolls clear above it, and is capped at half the stage (bug-forge 4).
 *
 * happy-dom does no layout, so the log is given geometry by hand, as `chatFollow.test.ts`
 * does, and the box's height is stubbed. The component CSS is compiled and applied where a
 * rule is what is asserted. Strings, numbers and booleans only, never `toEqual` on a node.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { flushSync, mount, unmount } from "svelte";
import { compile } from "svelte/compiler";

import type { LiveItem } from "@bit/contracts";

import { settle } from "./dom";

const { default: FloatingChat } =
  await import("./fixtures/FloatingChat.svelte");
const { default: FakeChatShell } =
  await import("./fixtures/FakeChatShell.svelte");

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
  goalId: null,
  importId: "imp_1",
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

/**
 * The box reports `height` as its `clientHeight` until the test ends; the setter returned
 * changes it, as the box growing into a dock would.
 */
const composerHeight = (height: number): ((next: number) => void) => {
  let current = height;
  const real = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("floating-composer")
        ? current
        : (real?.get?.call(this) ?? 0);
    },
  });
  cleanups.push(() => {
    if (real !== undefined)
      Object.defineProperty(HTMLElement.prototype, "clientHeight", real);
  });
  return (next) => {
    current = next;
  };
};

/**
 * A `ResizeObserver` a test fires by hand (happy-dom's observes nothing), installed before
 * a chat mounts; `resize()` calls every live observer back, as a layout would, or only
 * those watching an element that matches `only` — what a layout does when one box changed
 * size and the rest did not.
 */
const resizes = (): ((only?: string) => void) => {
  const real = globalThis.ResizeObserver;
  const live = new Set<FakeResizeObserver>();
  class FakeResizeObserver {
    readonly watched: Element[] = [];
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
      this.watched.push(target);
      live.add(this);
    }
    unobserve(): void {}
    disconnect(): void {
      live.delete(this);
    }
    fire(): void {
      this.callback([], this as unknown as ResizeObserver);
    }
  }
  globalThis.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;
  cleanups.push(() => {
    globalThis.ResizeObserver = real;
  });
  return (only) => {
    for (const observer of live)
      if (
        only === undefined ||
        observer.watched.some((each) => each.matches(only))
      )
        observer.fire();
    flushSync();
  };
};

/** `Chat`'s own CSS, compiled and applied: the DOM suite injects none. */
const applyChatCss = async (): Promise<void> => {
  const path = new URL("../../src/lib/components/Chat.svelte", import.meta.url)
    .pathname;
  const { css } = compile(await Bun.file(path).text(), {
    filename: path,
    generate: "client",
    css: "external",
    dev: true,
  });
  const sheet = document.createElement("style");
  sheet.textContent = css?.code ?? "";
  document.head.append(sheet);
  cleanups.push(() => sheet.remove());
};

const floating = (layout: "panel" | "thread" = "panel", docked = false) => {
  const target = document.body.appendChild(document.createElement("div"));
  const chat = mount(FloatingChat, { target, props: { layout, docked } });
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
  const stage = target.querySelector(".floating-stage");
  if (!(stage instanceof HTMLElement)) throw new Error("no stage");
  return { chat, target, box, geometry, short, stage };
};

describe("the floating composer", () => {
  test("the composer sits over the log, inside its stage, with no footnote anywhere", () => {
    const { target, stage } = floating();
    expect(stage.querySelector("ol.groups") !== null).toBe(true);
    expect(stage.querySelector(".floating-composer.afloat #box") !== null).toBe(
      true,
    );
    // bug-forge 8: the durability footnote is gone, panel and thread alike.
    expect(target.querySelector(".footnote")).toBeNull();
    expect(floating("thread").target.querySelector(".footnote")).toBeNull();
  });

  test("the log's bottom padding is the box's resting height", async () => {
    composerHeight(120);
    await applyChatCss();
    const { box, stage } = floating("thread");
    flushSync();
    expect(stage.style.getPropertyValue("--rest")).toBe("120px");
    expect(getComputedStyle(box).paddingBottom).toBe("calc(120px + 12px)");
  });

  test("a long draft is not taken as the padding: it covers the log", () => {
    const grow = composerHeight(120);
    const resize = resizes();
    const { chat, stage } = floating("thread");
    expect(stage.style.getPropertyValue("--rest")).toBe("120px");
    chat.setLongDraft(true);
    grow(300);
    resize();
    expect(stage.style.getPropertyValue("--rest")).toBe("120px");
    expect(stage.querySelector(".floating-composer.docked")).toBeNull();
  });

  test("scrolled up, a new message leaves the view where it is and ↓ Latest brings it back", () => {
    const { chat, target, box, geometry, short } = floating("thread");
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

    // ↓ Latest: to the newest message, following again, with focus in the box.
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

  test("scrolled up, the dock opening leaves the view where it is, its height the padding", () => {
    const grow = composerHeight(120);
    const resize = resizes();
    const { chat, box, geometry, stage } = floating("thread");
    chat.write([reply(1), reply(2)]);
    flushSync();
    box.scrollTop = 250;
    box.dispatchEvent(new Event("scroll"));
    const before = box.scrollTop;
    chat.setDock(true);
    flushSync();
    expect(
      stage.querySelector(".floating-composer.docked .question-dock") !== null,
    ).toBe(true);
    grow(260);
    resize();
    expect(geometry.top).toBe(before);
    expect(stage.style.getPropertyValue("--rest")).toBe("260px");
  });

  test("at the bottom, the dock opening keeps the last line in view above it, and closing gives the box's padding back", () => {
    const grow = composerHeight(120);
    const resize = resizes();
    const { chat, geometry, short, stage } = floating("thread");
    chat.write([reply(1), reply(2)]);
    flushSync();
    expect(short()).toBe(0);
    expect(stage.style.getPropertyValue("--rest")).toBe("120px");

    // The dock replaces the box and is taller: the padding grows by the difference.
    chat.setDock(true);
    flushSync();
    geometry.content += 140;
    grow(260);
    resize();
    expect(stage.style.getPropertyValue("--rest")).toBe("260px");
    expect(short()).toBe(0);

    // It grows again (a second field, a longer answer): followed again.
    geometry.content += 40;
    grow(300);
    resize();
    expect(stage.style.getPropertyValue("--rest")).toBe("300px");
    expect(short()).toBe(0);

    // Answered: the box comes back, and so does its resting padding.
    chat.setDock(false);
    flushSync();
    geometry.content -= 180;
    grow(120);
    resize();
    expect(stage.style.getPropertyValue("--rest")).toBe("120px");
  });
});

describe("the view follows the padding (bug-forge A fix 1, L4)", () => {
  // Live, a dock opening or growing resizes the box and nothing in the log: the rows'
  // observer stays quiet, so only the padding's own follow keeps the last line in view.
  test("at the bottom, only the dock's height changing still keeps the last line in view", () => {
    const grow = composerHeight(120);
    const resize = resizes();
    const { chat, geometry, short, stage } = floating("thread");
    chat.write([reply(1), reply(2)]);
    flushSync();
    expect(short()).toBe(0);

    chat.setDock(true);
    flushSync();
    // The padding grows by 140 px: so does the log's scroll height.
    geometry.content += 140;
    grow(260);
    resize(".floating-composer");
    expect(stage.style.getPropertyValue("--rest")).toBe("260px");
    expect(short()).toBe(0);
  });

  test("scrolled up, the same change leaves the view where it is", () => {
    const grow = composerHeight(120);
    const resize = resizes();
    const { chat, box, geometry, stage } = floating("thread");
    chat.write([reply(1), reply(2)]);
    flushSync();
    box.scrollTop = 250;
    box.dispatchEvent(new Event("scroll"));
    chat.setDock(true);
    flushSync();
    geometry.content += 140;
    grow(260);
    resize(".floating-composer");
    expect(stage.style.getPropertyValue("--rest")).toBe("260px");
    expect(geometry.top).toBe(250);
  });
});

describe("a capped dock keeps its header and Send in view (bug-forge A fix 1, L3)", () => {
  test("the dock's header sticks to the top of the box that scrolls, its footer to the bottom", async () => {
    await applyChatCss();
    const { chat, target } = floating("thread");
    chat.write([reply(1), reply(2)]);
    flushSync();
    chat.setDock(true);
    flushSync();
    const head = target.querySelector(
      ".floating-composer.afloat.docked .question-dock > .head",
    );
    const foot = target.querySelector(
      ".floating-composer.afloat.docked .question-dock > .foot",
    );
    if (head === null || foot === null)
      throw new Error("no dock header or footer");
    expect(getComputedStyle(head).position).toBe("sticky");
    expect(getComputedStyle(head).top).toBe("0px");
    expect(getComputedStyle(foot).position).toBe("sticky");
    // The box itself is what scrolls, so that is what they stick to.
    const afloat = target.querySelector(".floating-composer.afloat.docked");
    if (afloat === null) throw new Error("no docked box");
    expect(getComputedStyle(afloat).overflowY).toBe("auto");
    /*
     * A sticky foot sticks to the scroller's padding edge, so it is pulled down by the box's
     * bottom padding to sit on the window's edge: nothing of the dock shows in a strip under
     * it (bug-forge C2 fix 1, L4). Read as the rule writes it (happy-dom does not resolve
     * `calc`), against the padding it must cancel.
     */
    const padding = getComputedStyle(afloat).paddingBottom;
    expect(padding).toBe("14px");
    expect(getComputedStyle(foot).bottom).toBe(`calc(-1 * ${padding})`);
  });
});

describe("a docked question over the log", () => {
  test("is capped at half the stage and scrolls inside; the heading stays, and so does ↓ Latest", async () => {
    await applyChatCss();
    const { chat, target, box, geometry } = floating();
    chat.write([reply(1), reply(2)]);
    flushSync();
    box.scrollTop = geometry.top - 300;
    box.dispatchEvent(new Event("scroll"));
    flushSync();
    expect(target.querySelector("button.latest") !== null).toBe(true);
    const section = target.querySelector("section.chat");
    const head = target.querySelector("section.chat > .head");
    if (head === null) throw new Error("no heading");
    expect(section?.classList.contains("docked")).toBe(false);

    chat.setDock(true);
    flushSync();
    expect(section?.classList.contains("docked")).toBe(true);
    const afloat = target.querySelector(".floating-composer.afloat.docked");
    if (afloat === null) throw new Error("no docked box");
    expect(getComputedStyle(afloat).maxHeight).toBe("50%");
    expect(getComputedStyle(afloat).overflowY).toBe("auto");
    // Half the stage leaves the heading uncovered: it is not hidden any more.
    expect(getComputedStyle(head).visibility).not.toBe("hidden");
    expect(target.querySelector("button.latest") !== null).toBe(true);

    chat.setDock(false);
    flushSync();
    expect(section?.classList.contains("docked")).toBe(false);
    expect(target.querySelector(".floating-composer.docked")).toBeNull();
    expect(target.querySelector("button.latest") !== null).toBe(true);
  });
});

describe("the chat shell, floating", () => {
  const shell = async (asking = false) => {
    const root = document.body.appendChild(document.createElement("div"));
    const chat = mount(FakeChatShell, {
      target: root,
      props: { calls: [], floating: true, asking, items: [reply(1)] },
    });
    cleanups.push(() => {
      void unmount(chat);
      root.remove();
    });
    flushSync();
    await settle();
    return { root, chat };
  };

  test("the box, its notices and Stop float over the thread, nothing under them", async () => {
    const { root } = await shell();
    const afloat = root.querySelector(
      ".chat.thread.floating .floating-stage > .floating-composer.afloat",
    );
    expect(afloat?.querySelector("textarea#fake-message") !== null).toBe(true);
    expect(afloat?.querySelector(".notice")?.textContent?.trim()).toBe(
      "The last message was delivered.",
    );
    expect(afloat?.querySelector(".footnote")).toBeNull();
    expect(root.querySelector(".chat")?.classList.contains("docked")).toBe(
      false,
    );
  });

  test("a question docks inside the floating box, which is then not at rest", async () => {
    const { root } = await shell(true);
    const afloat = root.querySelector(".floating-composer.afloat.docked");
    expect(afloat?.querySelector("section.question-dock") !== null).toBe(true);
    expect(root.querySelector("textarea#fake-message")).toBeNull();
    expect(root.querySelector(".chat")?.classList.contains("docked")).toBe(
      true,
    );
  });
});
