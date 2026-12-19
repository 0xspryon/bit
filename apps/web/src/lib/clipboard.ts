/**
 * Copying text to the clipboard, from any origin bit is served on.
 *
 * `navigator.clipboard` exists only in a **secure context**: `https:`, or a loopback origin
 * such as `http://127.0.0.1:9292`. bit opened from the operator's tablet over the home
 * network (`BIT_HOST`, `docs/release.md`) is `http://192.168.x.y:9292`, which is neither,
 * so there the property is `undefined`. Every Copy in the app used to report "Copy failed"
 * there, or, in two places, do nothing at all.
 *
 * So the Clipboard API is tried first, and where it is missing or refuses, the text goes
 * through a hidden `<textarea>` and `document.execCommand("copy")`. That command is
 * deprecated but every browser bit targets still honours it inside a click handler, in a
 * secure context or not; it is the fallback, never the first choice.
 *
 * `true` when one of the two reported a copy, `false` when neither could. A caller says
 * "Copied" or "Copy failed" from that and nothing else.
 */
export const copyText = async (text: string): Promise<boolean> => {
  const clipboard =
    typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard !== undefined) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Refused (permission, focus): the selection route may still work.
    }
  }
  return copyThroughSelection(text);
};

/** The fallback: a hidden text area, selected and copied, then removed. */
const copyThroughSelection = (text: string): boolean => {
  if (typeof document === "undefined" || document.body === null) return false;
  const previous =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : undefined;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  // Off screen but rendered: a `display: none` element cannot be selected.
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "-9999px";
  area.style.opacity = "0";
  document.body.append(area);
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    previous?.focus();
  }
};
