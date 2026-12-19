/**
 * Copying from a page that is not a secure context (round "lan").
 *
 * bit opened from a tablet as `http://192.168.x.y:9292` has no `navigator.clipboard`, and
 * every Copy used to fail there. `copyText` falls back to a selection copy; these hold that
 * the fallback runs, copies exactly the text, leaves nothing behind in the page, and that
 * the copy button says "Copied" from it.
 */
import { afterEach, describe, expect, test } from "bun:test";

import CopyButton from "../../src/lib/components/CopyButton.svelte";
import { copyText } from "../../src/lib/clipboard";
import { mountInto, settle, type Mounted } from "./dom";

const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
// happy-dom has no `execCommand`; a browser has it on `Document.prototype`. The stub is an
// own property of `document`, removed after each test.
const originalExec = Object.getOwnPropertyDescriptor(document, "execCommand");
let mounted: Mounted | undefined;

afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
  if (original === undefined) {
    Reflect.deleteProperty(navigator, "clipboard");
  } else {
    Object.defineProperty(navigator, "clipboard", original);
  }
  if (originalExec === undefined) {
    Reflect.deleteProperty(document, "execCommand");
  } else {
    Object.defineProperty(document, "execCommand", originalExec);
  }
});

/** No Clipboard API, as on a plain-HTTP LAN origin; `execCommand` records the hidden text area's text. */
const insecureContext = (answer = true): string[] => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  const copied: string[] = [];
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: (command: string): boolean => {
      const area = document.querySelector("textarea[aria-hidden='true']");
      if (command === "copy" && area instanceof HTMLTextAreaElement) {
        copied.push(area.value);
      }
      return answer;
    },
  });
  return copied;
};

describe("copyText without the Clipboard API", () => {
  test("copies through a selection, and leaves no text area behind", async () => {
    const copied = insecureContext();
    const before = document.body.innerHTML;
    expect(await copyText("bit status --config-dir /x")).toBe(true);
    expect(copied).toEqual(["bit status --config-dir /x"]);
    expect(document.body.innerHTML).toBe(before);
  });

  test("says false when the selection copy is refused too", async () => {
    insecureContext(false);
    expect(await copyText("anything")).toBe(false);
  });

  test("the copy button says Copied from the fallback", async () => {
    const copied = insecureContext();
    mounted = mountInto(CopyButton, { text: "a reply", label: "Copy reply" });
    const button = mounted.target.querySelector("button");
    button?.click();
    await settle();
    await settle();
    expect(copied).toEqual(["a reply"]);
    expect(button?.getAttribute("title") ?? "").toBe("Copied");
  });
});
