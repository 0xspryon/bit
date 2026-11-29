/**
 * Every live "running" state is green, dot and label (bug-forge 6, 2026-11-28).
 *
 * One set of tokens says it — `--running-fg`, `--running-bg`, `--running-border` in
 * `tokens.css`, the success colours under another name — and each surface that draws a
 * running state takes its colour from them. Read from each component's style block, as
 * strings: the server renderer leaves scoped CSS out and the DOM suite lays nothing out.
 * Intent Claimed is not a running state of its own and keeps its info tint.
 */
import { describe, expect, test } from "bun:test";

/** Every file the tests read, read once up front: the suite's reads are synchronous. */
const FILES = [
  "styles/tokens.css",
  "screens/Goals.svelte",
  "screens/Goal.svelte",
  "components/GoalStatusChip.svelte",
  "components/TitleBar.svelte",
  "components/AttemptChip.svelte",
  "components/IntentStatusMark.svelte",
  "screens/AgentSessions.svelte",
  "components/GoalSessionPicker.svelte",
  "components/PlannerTab.svelte",
  "components/PlannerChannels.svelte",
  "components/SubagentChip.svelte",
  "components/SubagentCard.svelte",
  "components/ChatItem.svelte",
  "components/IntentList.svelte",
  "components/ComposeBox.svelte",
] as const;
const texts = new Map<string, string>(
  await Promise.all(
    FILES.map(
      async (path) =>
        [
          path,
          await Bun.file(new URL(`../src/lib/${path}`, import.meta.url)).text(),
        ] as const,
    ),
  ),
);

const source = (path: string): string => {
  const text = texts.get(path);
  if (text === undefined) throw new Error(`not read: ${path}`);
  return text;
};

const styleOf = (path: string): string =>
  /<style>([\s\S]*)<\/style>/.exec(source(path))?.[1] ?? "";

/** The declarations of the one rule whose selector is exactly `selector`. */
const rule = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(
    css,
  );
  if (found === null) throw new Error(`no rule '${selector}'`);
  return found[1] ?? "";
};

/** A theme block of `tokens.css`. */
const theme = (name: "dark" | "light"): string => {
  const css = source("styles/tokens.css");
  return rule(css, `:root[data-theme="${name}"]`);
};

describe("the running tokens", () => {
  test("are the success colours on both themes, the light green dark enough for small text", () => {
    const dark = theme("dark");
    expect(dark).toContain("--running-fg: var(--state-fg-success);");
    expect(dark).toContain("--running-bg: var(--state-bg-success);");
    expect(dark).toContain("--running-border: var(--state-border-success);");
    const light = theme("light");
    expect(light).toContain("--state-fg-success: #157a3a;");
    expect(light).toContain("--running-fg: var(--state-fg-success);");
    // Dark is unchanged (bug-forge A fix 1).
    expect(dark).toContain("--state-fg-success: #6bd586;");
    expect(light).toContain("--running-bg: var(--state-bg-success);");
    expect(light).toContain("--running-border: var(--state-border-success);");
  });

  test("the light green reads at 4.5:1 or better on every light surface and the success tint", () => {
    const luminance = (hex: string): number => {
      const channel = (at: number): number => {
        const value = parseInt(hex.slice(at, at + 2), 16) / 255;
        return value <= 0.04045
          ? value / 12.92
          : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    };
    const contrast = (a: string, b: string): number => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
    };
    // Light: base, deep/layer-01, layer-02, layer-03, and the success tint.
    for (const background of [
      "#ffffff",
      "#fafafa",
      "#f2f2f2",
      "#eeeeee",
      "#e7f9ea",
    ]) {
      expect(contrast("#157a3a", background)).toBeGreaterThanOrEqual(4.5);
    }
    // Dark: the success green on the base and on its tint.
    for (const background of ["#242424", "#2e2e2e", "#14361d"]) {
      expect(contrast("#6bd586", background)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("each running surface takes its colour from them", () => {
  const cases: readonly [string, string, string][] = [
    // The Goals list: the word and its dot.
    ["screens/Goals.svelte", ".state.running", "var(--running-fg)"],
    ["screens/Goals.svelte", ".dot", "var(--running-fg)"],
    // The goal page's Planner tab dot while a round runs.
    ["screens/Goal.svelte", ".dot.running", "var(--running-fg)"],
    // The title bar's chip, and its goal switcher's rows.
    ["components/GoalStatusChip.svelte", ".chip.running", "var(--running-fg)"],
    ["components/TitleBar.svelte", ".goal-state.running", "var(--running-fg)"],
    ["components/TitleBar.svelte", ".state-dot", "var(--running-fg)"],
    // An attempt's Running chip, once info blue (its own component since bug-forge C1).
    ["components/AttemptChip.svelte", ".running", "var(--running-fg)"],
    ["components/AttemptChip.svelte", ".running .mark", "var(--running-fg)"],
    // Agent sessions' running mark and the goal chat's session picker dot.
    [
      "screens/AgentSessions.svelte",
      ".mark.is-running .dot",
      "var(--running-fg)",
    ],
    [
      "components/GoalSessionPicker.svelte",
      ".dot.is-running",
      "var(--running-fg)",
    ],
    // The planner's running round, stage and segment.
    [
      "components/PlannerTab.svelte",
      ".round-status.running",
      "var(--running-fg)",
    ],
    ["components/PlannerTab.svelte", ".segment.running", "var(--running-fg)"],
    ["components/PlannerTab.svelte", ".glyph.running", "var(--running-fg)"],
    [
      "components/PlannerChannels.svelte",
      '.pill[data-tone="running"]',
      "var(--running-fg)",
    ],
    // Sub-agents: the chip's running count and a running card's mark.
    [
      "components/SubagentChip.svelte",
      ".count.running .dot",
      "var(--running-fg)",
    ],
    [
      "components/SubagentCard.svelte",
      '.mark[data-status="running"]',
      "var(--running-fg)",
    ],
    [
      "components/ChatItem.svelte",
      '.chip[data-tint="running"]',
      "var(--running-fg)",
    ],
    [
      "components/GoalSessionPicker.svelte",
      ".state.is-running",
      "var(--running-fg)",
    ],
    // The run strip under Goals: "Running for 21s" and its pulse.
    ["components/ComposeBox.svelte", ".status-text", "var(--running-fg)"],
    ["components/ComposeBox.svelte", ".pulse", "var(--running-fg)"],
  ];
  for (const [path, selector, value] of cases) {
    test(`${path} ${selector}`, () => {
      expect(rule(styleOf(path), selector)).toContain(value);
    });
  }

  test("Claimed is not green: A9 H4's pulsing dot in the text colour (bug-forge C1)", () => {
    const css = styleOf("components/IntentStatusMark.svelte");
    expect(rule(css, ".dot")).toContain("var(--text-base)");
    expect(css).not.toContain("--running-fg");
  });
});
