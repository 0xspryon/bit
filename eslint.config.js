import js from "@eslint/js";
import ts from "typescript-eslint";

/**
 * `@bit/env`: every environment variable bit reads, and a loader that deletes secrets from
 * `process.env`. A server process's business, never a browser's — and the one entry of
 * the list below the Vite config may subtract.
 */
const theEnvironmentPackage = ["@bit/env", "@bit/env/*", "**/packages/env/**"];

/**
 * What browser-safe code may not reach for.
 *
 * The contracts and prompts packages and the web app all run in a browser, so a Bun builtin, a Node
 * builtin, the SQL layer or anything out of the server is a build that breaks at load
 * time rather than at review time. This is the list that stops it, and it is written
 * once because the exception below has to subtract from exactly this and nothing else.
 */
const notInTheBrowser = [
  "zod",
  "zod/*",
  "bun:*",
  "node:*",
  "effect/sql",
  "effect/sql/*",
  "@effect/sql-sqlite-bun",
  "@effect/sql-sqlite-bun/*",
  "@bit/server",
  "@bit/server/*",
  "**/apps/server/**",
  ...theEnvironmentPackage,
];

export default ts.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/.svelte-kit/**",
      "**/.turbo/**",
    ],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, ...ts.configs.recommended],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
      "no-restricted-imports": ["error", { patterns: ["zod", "zod/*"] }],
    },
  },
  {
    // `@bit/prompts` is browser code too: the web app renders previews and checks drafts
    // with it, so it is held to exactly what the contracts are.
    files: [
      "packages/contracts/**/*.ts",
      "packages/prompts/**/*.ts",
      "apps/web/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: notInTheBrowser }],
    },
  },
  {
    /**
     * The web app's tests and their runner, which are Bun programs rather than browser
     * code and need `bun:test` and `Bun.Transpiler` to say so.
     *
     * Narrowed to the two places that can be: files whose name ends in `.test.ts`, and
     * `test/`, which holds nothing the app imports. Everything else in the list above
     * still applies here — a test is still forbidden from reaching into `apps/server`,
     * because a web test that could do that would stop being a test of the web app.
     */
    files: [
      "apps/web/**/*.test.ts",
      "apps/web/test/**/*.ts",
      "packages/prompts/**/*.test.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: notInTheBrowser.filter((pattern) => pattern !== "bun:*") },
      ],
    },
  },
  {
    /**
     * The Vite config, which runs in Node when the dev server or a build starts and is
     * never shipped to a browser. It reads `BIT_SERVER_URL` and `PORT` through `@bit/env`
     * like every other reader of bit's variables, so it may import that package and
     * nothing else this list forbids.
     */
    files: ["apps/web/vite.config.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: notInTheBrowser.filter(
            (pattern) => !theEnvironmentPackage.includes(pattern),
          ),
        },
      ],
    },
  },
);
