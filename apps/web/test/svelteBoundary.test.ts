/**
 * The browser-safety import boundary, for `.svelte` files.
 *
 * ESLint's `no-restricted-imports` boundary (`eslint.config.js`, `notInTheBrowser`) is
 * configured for `**\/*.ts` only, so a `.svelte` component could import `@bit/env`, the
 * server or a Bun/Node built-in and lint would say nothing (slice 1 review, 2026-11-08).
 * This test reads every component's source and applies the same list by text. Keep the
 * patterns below in step with `notInTheBrowser`; the `.ts` side stays ESLint's job.
 */
import { describe, expect, test } from "bun:test";

// Web tests may use `bun:*` and Bun's globals, never `node:*` (eslint.config.js).
const webSource = `${import.meta.dir}/../src`;

/** Module specifiers a browser file may not import, as `notInTheBrowser` spells them. */
const forbidden: readonly RegExp[] = [
  /^zod(\/|$)/,
  /^bun:/,
  /^node:/,
  /^effect\/sql(\/|$)/,
  /^@effect\/sql-sqlite-bun(\/|$)/,
  /^@bit\/server(\/|$)/,
  /^@bit\/env(\/|$)/,
  /(^|\/)apps\/server(\/|$)/,
];

const svelteFiles = (directory: string): readonly string[] =>
  [...new Bun.Glob("**/*.svelte").scanSync({ cwd: directory })].map(
    (relative) => `${directory}/${relative}`,
  );

/** Each component with its source text. */
const components = async (): Promise<
  readonly { readonly file: string; readonly text: string }[]
> =>
  Promise.all(
    svelteFiles(webSource).map(async (file) => ({
      file,
      text: await Bun.file(file).text(),
    })),
  );

/** Every specifier in `import … from "x"`, `import "x"`, `export … from "x"` and `import("x")`. */
export const importedSpecifiers = (text: string): readonly string[] => {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns)
    for (const match of text.matchAll(pattern))
      if (match[1] !== undefined) found.push(match[1]);
  return found;
};

describe("a .svelte component imports nothing the browser cannot run", () => {
  test("the scan finds components and their imports (not vacuous)", async () => {
    const found = await components();
    expect(found.length).toBeGreaterThan(10);
    expect(found.some(({ text }) => importedSpecifiers(text).length > 0)).toBe(
      true,
    );
  });

  test("the specifier reader catches every import form", () => {
    expect(
      importedSpecifiers(
        [
          `import { a } from "@bit/env";`,
          `import * as b from '@bit/server/x';`,
          `import "node:fs";`,
          `export { c } from "bun:sqlite";`,
          `const d = await import("../../server/apps/server/src/main");`,
        ].join("\n"),
      ),
    ).toEqual([
      "@bit/env",
      "@bit/server/x",
      "bun:sqlite",
      "node:fs",
      "../../server/apps/server/src/main",
    ]);
  });

  test("no component imports a forbidden module", async () => {
    const offenders = (await components()).flatMap(({ file, text }) =>
      importedSpecifiers(text)
        .filter((specifier) =>
          forbidden.some((pattern) => pattern.test(specifier)),
        )
        .map(
          (specifier) => `${file.slice(webSource.length + 1)}: ${specifier}`,
        ),
    );
    expect(offenders).toEqual([]);
  });
});
