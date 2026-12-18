import { describe, expect, test } from "bun:test";

import { DEV_PORT } from "./devPort";
import { devProxyTarget } from "./devProxy";

describe("the Vite dev proxy's target (release review L6)", () => {
  test("with PORT unset it is the dev server's port, never the release's 9292", () => {
    expect(DEV_PORT).toBe(3000);
    expect(devProxyTarget({})).toBe("http://127.0.0.1:3000");
    expect(devProxyTarget({ PORT: "" })).toBe("http://127.0.0.1:3000");
  });

  test("PORT moves it, and BIT_SERVER_URL wins", () => {
    expect(devProxyTarget({ PORT: "3100" })).toBe("http://127.0.0.1:3100");
    expect(
      devProxyTarget({
        PORT: "3100",
        BIT_SERVER_URL: " http://10.0.0.2:4000 ",
      }),
    ).toBe("http://10.0.0.2:4000");
  });
});
