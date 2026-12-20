/**
 * A Sentry-protocol envelope recorder, for tests and live checks only (release design §7).
 *
 * A `Bun.serve` on an ephemeral loopback port that answers every `POST` with `200` and
 * keeps what it was sent: the request as it arrived (path, query, headers, the bytes) and
 * each envelope parsed into its header and items. Its {@link Recorder.dsn} points the SDK,
 * or bit's browser tunnel, at it, so a test asserts on what Rustrak would have received
 * without a network or a Rustrak.
 *
 * Nothing in the server's own runtime imports it.
 */
import { gunzipSync } from "node:zlib";

/** One item of an envelope: its header's `type` and its payload, JSON-parsed when it is JSON. */
export interface RecordedItem {
  readonly type: string;
  readonly header: Record<string, unknown>;
  readonly payload: unknown;
}

export interface RecordedEnvelope {
  readonly header: Record<string, unknown>;
  readonly items: readonly RecordedItem[];
}

/** One request as it reached the recorder. */
export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The body as sent, before any `content-encoding` is undone. */
  readonly body: Uint8Array;
}

export interface Recorder {
  /** `http://<key>@127.0.0.1:<port>/<project>`: a DSN that reports here. */
  readonly dsn: string;
  readonly port: number;
  readonly envelopes: () => readonly RecordedEnvelope[];
  readonly requests: () => readonly RecordedRequest[];
  /** Waits until `count` envelopes are in, or `timeoutMs` has passed; returns what is in. */
  readonly waitFor: (
    count: number,
    timeoutMs?: number,
  ) => Promise<readonly RecordedEnvelope[]>;
  /** Closes the port at once: a later send finds nothing listening. */
  readonly stop: () => void;
}

export const RECORDER_KEY = "0123456789abcdef0123456789abcdef";
export const RECORDER_PROJECT = "7";

const decoder = new TextDecoder();

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * An envelope's bytes as header and items: newline-separated, each item a header line and
 * a payload that is `length` bytes when the header says so and runs to the next newline
 * when it does not.
 */
export const parseEnvelope = (bytes: Uint8Array): RecordedEnvelope => {
  let offset = 0;
  const line = (): Uint8Array | undefined => {
    if (offset >= bytes.length) return undefined;
    const end = bytes.indexOf(0x0a, offset);
    const stop = end === -1 ? bytes.length : end;
    const slice = bytes.subarray(offset, stop);
    offset = stop + 1;
    return slice;
  };
  const header = asRecord(parseJson(decoder.decode(line())));
  const items: RecordedItem[] = [];
  for (;;) {
    const raw = line();
    if (raw === undefined) break;
    if (raw.length === 0) continue;
    const itemHeader = asRecord(parseJson(decoder.decode(raw)));
    const length = itemHeader["length"];
    let payload: Uint8Array;
    if (typeof length === "number") {
      payload = bytes.subarray(offset, offset + length);
      offset += length + 1;
    } else {
      payload = line() ?? new Uint8Array();
    }
    items.push({
      type: typeof itemHeader["type"] === "string" ? itemHeader["type"] : "",
      header: itemHeader,
      payload: parseJson(decoder.decode(payload)),
    });
  }
  return { header, items };
};

/** Starts a recorder on a free loopback port. */
export const startRecorder = (): Promise<Recorder> => {
  const envelopes: RecordedEnvelope[] = [];
  const requests: RecordedRequest[] = [];
  const waiters = new Set<() => void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = new Uint8Array(await request.arrayBuffer());
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      requests.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        headers,
        body,
      });
      if (request.method === "POST") {
        const plain =
          headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
        envelopes.push(parseEnvelope(plain));
        for (const wake of waiters) wake();
      }
      return Response.json({});
    },
  });
  const port = server.port ?? 0;
  return Promise.resolve({
    dsn: `http://${RECORDER_KEY}@127.0.0.1:${String(port)}/${RECORDER_PROJECT}`,
    port,
    envelopes: () => [...envelopes],
    requests: () => [...requests],
    waitFor: (count, timeoutMs = 5_000) =>
      new Promise((resolve) => {
        if (envelopes.length >= count) {
          resolve([...envelopes]);
          return;
        }
        const done = () => {
          waiters.delete(check);
          clearTimeout(timer);
          resolve([...envelopes]);
        };
        const check = () => {
          if (envelopes.length >= count) done();
        };
        const timer = setTimeout(done, timeoutMs);
        waiters.add(check);
      }),
    stop: () => {
      void server.stop(true);
    },
  });
};

/** Every item of every envelope, of one type: `event`, `check_in`, … */
export const itemsOf = (
  envelopes: readonly RecordedEnvelope[],
  type: string,
): readonly Record<string, unknown>[] =>
  envelopes.flatMap((envelope) =>
    envelope.items
      .filter((item) => item.type === type)
      .map((item) => asRecord(item.payload)),
  );
