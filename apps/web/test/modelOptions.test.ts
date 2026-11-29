/**
 * What a picker remembers of a model, and what a run and an import are dispatched with.
 *
 * ## Why these are here and not beside the contract
 *
 * The rules themselves are pure and live in `@bit/contracts`'s `modelOption.ts`, because
 * the server resolves with exactly the same functions — a browser that normalised
 * differently from the server would show one thing and run another. They are exercised
 * from this package because this is where the *stateful* half is: which bucket a choice
 * lands in, what survives a model change, and what the composer ends up sending. A test
 * of `displayedModelOption` alone would miss every one of those, and `@bit/contracts` has
 * no test runner of its own to add one to without touching the lockfile.
 *
 * The server's half of the same rules — resolution against *its* catalogue, and what
 * reaches `createSession` — is `apps/server/src/run/supervisor.test.ts`, and
 * `apps/server/src/import/scopeImporter.test.ts` for an importer session.
 *
 * Like `app.test.ts`, nothing here renders a component: every assertion is about a field
 * the picker reads.
 */
import { describe, expect, test } from "bun:test";
import {
  displayedModelOption,
  type ModelOptionDescriptor,
} from "@bit/contracts";

import { App } from "../src/lib/app.svelte";
import { FakeServer, harnessInstance, ok } from "./fakeServer";

/** `effort`, with a default and two levels. The shape both harnesses report. */
const effort: ModelOptionDescriptor = {
  id: "effort",
  label: "Thinking",
  type: "select",
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
};

/**
 * Two instances, each with a model that offers reasoning and one that offers nothing.
 *
 * Both halves are load-bearing: the models prove that a choice does not follow a model
 * change, and the two instances prove that it does not follow a harness change either.
 */
const signedIn = async (): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onHarnesses = () =>
    ok([
      harnessInstance({
        instanceId: "pi",
        displayName: "Pi",
        isDefault: true,
        defaultModel: "openai/one",
        models: [
          { id: "openai/one", optionDescriptors: [effort] },
          { id: "openai/plain" },
        ],
      }),
      harnessInstance({
        instanceId: "claude-code",
        displayName: "Claude Code",
        isDefault: false,
        defaultModel: "claude-sonnet-5",
        models: [{ id: "claude-sonnet-5", optionDescriptors: [effort] }],
      }),
    ]);
  const app = new App(fake);
  app.password = "correct-horse";
  await app.connect();
  return { app, fake };
};

/** Signed in, on a target, with the importer's model resolved by the server to Pi's `one`. */
const readyToImport = async (): Promise<{ app: App; fake: FakeServer }> => {
  const { app, fake } = await signedIn();
  fake.onImporterModel = () =>
    ok({
      instanceId: "pi",
      model: "openai/one",
      origin: "preferred",
      detail: "Pi offers openai/one",
    });
  await app.openTarget("acme-corp");
  app.toSection("assets");
  app.openImporter();
  await new Promise((resolve) => setTimeout(resolve, 0));
  app.setProgramLink(
    app.programLinks[0]?.id ?? 1,
    "https://hackerone.com/acme/policy",
  );
  return { app, fake };
};

/*
 * The store's rules, asked of the importer's picker: the one picker that keeps choices
 * per model (bug-forge C2 fix 1 took the run strip's twin out with the strip; the Run
 * dialog's pill holds its own choice and sends it at once).
 */
describe("what a choice survives", () => {
  test("a choice is kept per model, and switching back restores it", async () => {
    const { app } = await readyToImport();

    app.pickImportModelOption("effort", "high");
    expect(app.pickedImportModelOptions).toEqual([
      { id: "effort", value: "high" },
    ]);

    // Switching model does not carry it over...
    app.pickImportModel("openai/plain");
    expect(app.pickedImportModelOptions).toEqual([]);

    // ...and does not lose it either.
    app.pickImportModel("openai/one");
    expect(app.pickedImportModelOptions).toEqual([
      { id: "effort", value: "high" },
    ]);
  });

  test("a choice is kept per instance, so switching harness cannot mix them", async () => {
    const { app } = await readyToImport();

    app.pickImportModelOption("effort", "high");
    app.pickImportInstance("claude-code");

    expect(app.effectiveImportModel).toBe("claude-sonnet-5");
    // The same descriptor id on a different instance's model, and none of the other
    // instance's choice.
    expect(app.importModelDescriptors.map((entry) => entry.id)).toEqual([
      "effort",
    ]);
    expect(app.pickedImportModelOptions).toEqual([]);

    app.pickImportModelOption("effort", "low");
    app.pickImportInstance("pi");
    app.pickImportModel("openai/one");
    expect(app.pickedImportModelOptions).toEqual([
      { id: "effort", value: "high" },
    ]);
  });

  test("an option the model does not offer cannot be set", async () => {
    const { app } = await readyToImport();

    app.pickImportModelOption("madeUp", "yes");

    expect(app.pickedImportModelOptions).toEqual([]);
    expect(app.droppedImportModelOptions).toEqual([]);
  });

  test("a model the catalogue does not list offers nothing, and is not refused", async () => {
    const { app } = await readyToImport();

    app.pickImportModel("openai/never-heard-of-it");

    expect(app.importModelView).toBeUndefined();
    expect(app.importModelDescriptors).toEqual([]);
    expect(app.effectiveImportModel).toBe("openai/never-heard-of-it");
  });
});

describe("what the picker shows", () => {
  test("nothing set shows the model's default, marked as not the operator's", () => {
    const shown = displayedModelOption(effort, []);
    expect(shown).toEqual({
      value: "default",
      label: "Default",
      known: true,
      explicit: false,
    });
  });

  test("a choice set shows that choice", () => {
    expect(
      displayedModelOption(effort, [{ id: "effort", value: "low" }]),
    ).toEqual({ value: "low", label: "Low", known: true, explicit: true });
  });

  test("a stale value is shown as itself rather than relabelled", () => {
    // The subtlest rule in `modelOption.ts`, and the reason display bypasses
    // normalisation: a run would fall back to `default` here, and showing "Default" would
    // tell an operator their choice is still in effect under another name.
    const shown = displayedModelOption(effort, [
      { id: "effort", value: "xhigh" },
    ]);
    expect(shown).toEqual({
      value: "xhigh",
      label: "xhigh",
      known: false,
      explicit: true,
    });
  });
});

/**
 * What a run sends: the Run dialog's pill when changed, nothing when not (bug-forge C2 fix
 * 1, M2). A review found a level picked for one changed run riding along on every later
 * unchanged one, recorded by the server as the operator's pick.
 */
describe("what a run is dispatched with", () => {
  const sentPick = (fake: FakeServer, nth = 0): unknown =>
    fake.calls.filter((entry) => entry.method === "startRun")[nth]?.args[3];

  const readyToRun = async (): Promise<{ app: App; fake: FakeServer }> => {
    const { app, fake } = await signedIn();
    await app.openTarget("acme-corp");
    app.runIntentId = "intent-1";
    return { app, fake };
  };

  const pill = (
    harness: string | null,
    model: string | null,
    thinking: string | null,
  ) => ({ harness, model, thinking });

  test("an unchanged pill sends nothing at all", async () => {
    const { app, fake } = await readyToRun();

    await app.startRunWith(pill("pi", "openai/one", "high"), false);

    expect(fake.countOf("startRun")).toBe(1);
    // Absent, not `[]` and not the pill: the chain decides what runs.
    expect(sentPick(fake)).toEqual({});
  });

  test("an unchanged pill after a changed run with a thinking level still sends nothing", async () => {
    const { app, fake } = await readyToRun();

    // Run 1: the default instance's default model, changed to High.
    await app.startRunWith(pill("pi", "openai/one", "high"), true);
    expect(sentPick(fake, 0)).toEqual({
      instanceId: "pi",
      model: "openai/one",
      modelOptions: [{ id: "effort", value: "high" }],
    });

    // Run 2: left unchanged. Nothing of run 1 rides along.
    app.runIntentId = "intent-2";
    await app.startRunWith(pill("pi", "openai/one", null), false);
    expect(sentPick(fake, 1)).toEqual({});
  });

  test("a changed pill sends its own parts, and only those it sets", async () => {
    const { app, fake } = await readyToRun();

    await app.startRunWith(pill("claude-code", null, null), true);

    expect(sentPick(fake)).toEqual({ instanceId: "claude-code" });
  });

  test("a level is resolved against the pill's own model, so one it does not offer is not sent", async () => {
    const { app, fake } = await readyToRun();

    await app.startRunWith(pill("pi", "openai/plain", "high"), true);

    expect(sentPick(fake)).toEqual({ instanceId: "pi", model: "openai/plain" });
  });

  test("the model's own default level is sent as nothing", async () => {
    const { app, fake } = await readyToRun();

    await app.startRunWith(pill("pi", "openai/one", "default"), true);

    expect(sentPick(fake)).toEqual({ instanceId: "pi", model: "openai/one" });
  });
});

/**
 * The importer's picker sends options too (S3.5), from a store of its own.
 *
 * The run's cases above, asked of `startScopeImport`: absent when nothing was set, only
 * what was set, and nothing carried across a model change. The server resolves what arrives
 * again against the model it actually picked.
 */
describe("what an import is dispatched with", () => {
  const sentImportModel = (fake: FakeServer): unknown => {
    const call = fake.calls.find(
      (entry) => entry.method === "startScopeImport",
    );
    return (call?.args[2] as { importModel?: unknown } | undefined)
      ?.importModel;
  };

  test("the server's resolved model offers its descriptors to the column", async () => {
    const { app } = await readyToImport();
    expect(app.effectiveImportModel).toBe("openai/one");
    expect(app.importModelDescriptors.map((entry) => entry.id)).toEqual([
      "effort",
    ]);
  });

  test("nothing set sends no importModel at all", async () => {
    const { app, fake } = await readyToImport();
    await app.startScopeImport();
    expect(fake.countOf("startScopeImport")).toBe(1);
    expect(sentImportModel(fake)).toBeUndefined();
  });

  test("an option set on the resolved model is sent alone, for the server to resolve", async () => {
    const { app, fake } = await readyToImport();
    app.pickImportModelOption("effort", "high");
    await app.startScopeImport();
    // No model: the operator did not override it, so the server still applies D15's rule
    // and resolves the option against whatever that answers.
    expect(sentImportModel(fake)).toEqual({
      modelOptions: [{ id: "effort", value: "high" }],
    });
  });

  test("picking the default takes the setting off rather than sending it", async () => {
    const { app, fake } = await readyToImport();
    app.pickImportModelOption("effort", "high");
    app.pickImportModelOption("effort", "default");
    await app.startScopeImport();
    expect(sentImportModel(fake)).toBeUndefined();
  });

  test("a choice made on another model is not sent with this one", async () => {
    const { app, fake } = await readyToImport();
    app.pickImportModelOption("effort", "high");
    app.pickImportModel("openai/plain");
    await app.startScopeImport();
    expect(sentImportModel(fake)).toEqual({ model: "openai/plain" });
  });
});
