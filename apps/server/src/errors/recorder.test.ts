import { afterAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import { parseDsn } from "@bit/env";

import {
  RECORDER_KEY,
  RECORDER_PROJECT,
  itemsOf,
  parseEnvelope,
  startRecorder,
} from "./recorder";

const recorder = await startRecorder();
afterAll(async () => {
  await recorder.stop();
});

const encoder = new TextEncoder();

const ENVELOPE = [
  JSON.stringify({ event_id: "e1", dsn: recorder.dsn }),
  JSON.stringify({ type: "event" }),
  JSON.stringify({ message: "one\u00e9", level: "error" }),
  // A sized payload that holds a newline: read by its length, not to the newline.
  JSON.stringify({ type: "attachment", length: 9 }),
  "line\nfive",
  JSON.stringify({ type: "check_in" }),
  JSON.stringify({ monitor_slug: "goal-loop", status: "ok" }),
].join("\n");

describe("the envelope recorder", () => {
  test("its DSN names its port, key and project", () => {
    const dsn = parseDsn(recorder.dsn);
    expect(dsn?.publicKey).toBe(RECORDER_KEY);
    expect(dsn?.projectId).toBe(RECORDER_PROJECT);
    expect(dsn?.host).toBe(`127.0.0.1:${String(recorder.port)}`);
  });

  test("an envelope round-trips into its header and items, plain or gzipped", async () => {
    const url = `http://127.0.0.1:${String(recorder.port)}/api/7/envelope/?sentry_key=${RECORDER_KEY}`;
    await fetch(url, { method: "POST", body: ENVELOPE });
    await fetch(url, {
      method: "POST",
      body: gzipSync(encoder.encode(ENVELOPE)),
      headers: { "content-encoding": "gzip" },
    });
    const envelopes = await recorder.waitFor(2);
    expect(envelopes).toHaveLength(2);
    for (const envelope of envelopes) {
      expect(envelope.header).toEqual({ event_id: "e1", dsn: recorder.dsn });
      expect(envelope.items.map((item) => item.type)).toEqual([
        "event",
        "attachment",
        "check_in",
      ]);
      expect(envelope.items[1]?.payload).toBe("line\nfive");
    }
    expect(itemsOf(envelopes, "event")[0]).toEqual({
      message: "one\u00e9",
      level: "error",
    });
    expect(itemsOf(envelopes, "check_in")).toHaveLength(2);
    const [first] = recorder.requests();
    expect(first?.path).toBe("/api/7/envelope/");
    expect(first?.search).toBe(`?sentry_key=${RECORDER_KEY}`);
    expect(new TextDecoder().decode(first?.body)).toBe(ENVELOPE);
  });

  test("a trailing newline and an unsized last payload parse", () => {
    const parsed = parseEnvelope(
      encoder.encode(`{"a":1}\n{"type":"event"}\n{"x":2}\n`),
    );
    expect(parsed.items).toEqual([
      { type: "event", header: { type: "event" }, payload: { x: 2 } },
    ]);
  });
});
