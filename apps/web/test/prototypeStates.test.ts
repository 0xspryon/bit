/**
 * The prototype's state picker carries the label the release script looks for (lan review
 * L6): if it stopped carrying it, `scripts/release.ts`'s check would pass a build that
 * still shows the picker.
 */
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";

import { App } from "../src/lib/app.svelte";
import ScenarioBar from "../src/lib/components/ScenarioBar.svelte";
import { PROTOTYPE_STATES_LABEL } from "../src/lib/prototypeStates";
import { FakeCountdown } from "./fakeCountdown";
import { FakeServer } from "./fakeServer";

describe("the prototype's state picker", () => {
  test("closed or open, it carries the label the release build is checked for", () => {
    const app = new App(new FakeServer(), new FakeCountdown());
    const closed = render(ScenarioBar, { props: { app } }).body;
    expect(closed).toContain(`aria-label="${PROTOTYPE_STATES_LABEL}"`);
    app.statesOpen = true;
    const open = render(ScenarioBar, { props: { app } }).body;
    expect(open).toContain(`aria-label="${PROTOTYPE_STATES_LABEL}"`);
  });
});
