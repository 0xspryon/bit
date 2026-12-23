/**
 * Tests `record_asset` over real HTTP against a real SQLite file.
 *
 * The tool is the first slice of the target-scope design, and it is a precondition for
 * the rest of it: without a way to record a discovered artefact there is nothing to
 * label, and the design's second stated goal — that the operator can watch the client's
 * estate accumulate — is unreachable. `store.recordAsset` and the `RecordAssetInput`
 * contract already existed and were exercised only by `spike/persistenceProof.ts`; what
 * is new is the tool, so what is tested here is the tool's own boundary.
 *
 * Four properties, and the last two are the ones a reader should look for first:
 *
 * - A host and an endpoint both land, in `assets`, with their discovery rows.
 * - **An exact retry under one `operation_id` returns the first result and writes
 *   nothing.** That is the receipt, and it is what makes a lost HTTP response safe.
 * - **A different `operation_id` that finds the same canonical asset is new provenance
 *   about a known thing**, not a duplicate and not a replay. The two flags that say so
 *   are different flags and this asserts them apart, because conflating them is how a
 *   reader comes to believe a retry created something.
 * - An asset no scope entry would cover is still recorded. The design's Non-goals say
 *   recording is never gated, because recording an out-of-scope discovery is how the
 *   operator comes to know it exists — so there is nothing here that refuses one, and
 *   this file asserts that absence rather than leaving it to be inferred.
 *
 * The harness follows `mcp/server.test.ts`: one `ManagedRuntime` owning the layer stack,
 * a real credential issued into the layer's scope, and the stateless 2026-07-28 envelope
 * built once rather than per test.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Schema,
} from "effect";

import {
  ObservationStore,
  operatorScope,
  type StoredAsset,
} from "../persistence/store";
import { multiCaseWireArgs } from "../persistence/fixtures";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { RecordAsset } from "./tools";

const directory = mkdtempSync(join(tmpdir(), "bit-record-asset-"));
const databaseFile = join(directory, "hunt.sqlite");

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;

/** `0` is the fence a freshly seeded attempt carries, so this is the live authority. */
const CREDENTIAL = { ...BINDING, attemptFence: 0 } as const;

class TestCredential extends Context.Service<
  TestCredential,
  IssuedCredential
>()("test/RecordAssetCredential") {
  static readonly layer = Layer.effect(
    TestCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue(CREDENTIAL),
    ),
  );
}

const testLayer = Layer.mergeAll(
  ControlPlaneEndpoint.layer({}),
  TestCredential.layer,
).pipe(
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(
    TargetStores.ofStore(BINDING.targetId).pipe(
      Layer.provide(ObservationStore.layer(databaseFile)),
    ),
  ),
  Layer.provideMerge(ObservationStore.layer(databaseFile)),
);

const runtime = ManagedRuntime.make(testLayer);

let url = "";
let token = "";

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      // The attempt has to exist and be running: `checkAttemptAuthority` reads the row,
      // and `asset_discoveries` has real foreign keys to `intents` and `attempts`.
      yield* store.seedAttempt({
        ...BINDING,
        goalId: "goal-1",
        goal: "Map the client's externally reachable estate.",
        question: "What hosts and endpoints answer on the authorized ranges?",
        harnessInstanceId: "claude-code",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
      });
      const endpoint = yield* ControlPlaneEndpoint;
      url = endpoint.mcpUrl;
      token = Redacted.value((yield* TestCredential).token);
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;

const PROTOCOL_VERSION = "2026-07-28";

/**
 * The stateless revision's envelope.
 *
 * There is no handshake and no session id, so every request carries its own protocol
 * claim and `Mcp-Method`; `tools/call` additionally routes on `params.name`, which is why
 * `Mcp-Name` is set from the tool being called rather than hard-coded.
 */
const rpc = async (method: string, params: Record<string, unknown>) => {
  const routedName = params["name"];
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof routedName === "string" ? { "mcp-name": routedName } : {}),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body:
      text.length > 0 && text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : null,
  };
};

interface ToolOutcome {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
  readonly text: string;
}

/**
 * Reads a tool response without assuming which channel carried a refusal.
 *
 * This revision reports a schema-invalid payload as a tool error rather than a JSON-RPC
 * one, and a `failureMode: "return"` refusal comes back as prose in the first text block.
 * Either way the call was refused and nothing was written, so this reads both and the
 * tests do not care which channel the protocol chose. The text block is parsed as JSON
 * only when it looks like JSON, because a refusal message is prose.
 */
const outcomeOf = (body: Record<string, unknown> | null): ToolOutcome => {
  const result = body?.["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const text = result?.content?.[0]?.text ?? "";
  const rpcError = (body?.["error"] as { message?: string } | undefined)
    ?.message;
  return {
    isError: result?.isError === true || rpcError !== undefined,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
    text: rpcError ?? text,
  };
};

const record = async (args: Record<string, unknown>): Promise<ToolOutcome> =>
  outcomeOf(
    (await rpc("tools/call", { name: "record_asset", arguments: args })).body,
  );

/** Every asset in the file, which is the only target these credentials name. */
const storedAssets = (): Promise<readonly StoredAsset[]> =>
  runtime.runPromise(
    Effect.flatMap(ObservationStore, (store) => store.assets()),
  );

const discoveriesOf = (assetId: string) =>
  runtime.runPromise(
    Effect.flatMap(ObservationStore, (store) =>
      store.discoveriesOfAsset(assetId),
    ),
  );

/* ── The tool is on this endpoint, and its schema is the contract's ──────────────── */

describe("the advertised tool", () => {
  test("record_asset is offered to a worker, in snake_case", async () => {
    const tools = (
      (await rpc("tools/list", {})).body?.["result"] as {
        tools?: Array<{
          name: string;
          description: string;
          inputSchema: { properties: Record<string, unknown> };
        }>;
      }
    )?.tools;
    const tool = tools?.find((listed) => listed.name === "record_asset");
    expect(tool).toBeDefined();

    // Every advertised key must be a key the decoder accepts, and vice versa — the
    // property the single wire schema exists to give.
    const advertised = Object.keys(tool?.inputSchema.properties ?? {}).sort();
    const decoded = Object.keys(
      Schema.toJsonSchemaDocument(RecordAsset.parametersSchema).schema
        .properties ?? {},
    ).sort();
    expect(advertised).toEqual(decoded);
    expect(advertised).toEqual([
      "kind",
      "method",
      "note",
      "operation",
      "operation_id",
      "url",
    ]);
    // `operationId` would mean the advertised name and the decoded one had drifted.
    expect(advertised).not.toContain("operationId");
  });

  test("the description tells a worker to record what is out of scope too", async () => {
    const tools = (
      (await rpc("tools/list", {})).body?.["result"] as {
        tools?: Array<{ name: string; description: string }>;
      }
    )?.tools;
    const description =
      tools?.find((listed) => listed.name === "record_asset")?.description ??
      "";
    // The design's Non-goals: recording is never gated, because recording an
    // out-of-scope discovery is how the operator comes to know about it. A worker that
    // believed otherwise would silently drop the discoveries that matter most.
    expect(description).toContain("whether or not it is in scope");
    expect(description).toContain("Recording is not a claim of authorization");
  });
});

/* ── What a recorded asset looks like in the file ────────────────────────────────── */

describe("recording a host and an endpoint", () => {
  test("a host lands with its discovery row", async () => {
    const outcome = await record({
      operation_id: "op-host-1",
      kind: "host",
      url: "https://app.acme.test:443/",
      method: null,
      note: "Answered a TLS handshake on the authorized range.",
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.data["kind"]).toBe("host");
    // Identity is `host:port`, with the default port made explicit from the scheme.
    expect(outcome.data["identity"]).toBe("app.acme.test:443");
    expect(outcome.data["created"]).toBe(true);
    expect(outcome.data["replayed"]).toBe(false);
    expect(outcome.data["discoveries"]).toBe(1);

    const assetId = String(outcome.data["asset_id"]);
    const assets = await storedAssets();
    const stored = assets.find((asset) => asset.id === assetId);
    expect(stored?.kind).toBe("host");
    expect(stored?.host).toBe("app.acme.test");
    expect(stored?.port).toBe(443);
    // A host has no method, scheme or path, and the table's CHECK enforces it.
    expect(stored?.method).toBeNull();
    expect(stored?.scheme).toBeNull();
    expect(stored?.path).toBeNull();

    const discoveries = await discoveriesOf(assetId);
    expect(discoveries).toHaveLength(1);
    // The provenance migration `0010` makes `NOT NULL`, carried from the credential and
    // not from any argument the model sent.
    expect(discoveries[0]?.intent_id).toBe(BINDING.intentId);
    expect(discoveries[0]?.attempt_id).toBe(BINDING.attemptId);
    expect(discoveries[0]?.operation_id).toBe("op-host-1");
    // The URL as submitted is kept verbatim, so nothing about how it was found is lost
    // to normalisation.
    expect(discoveries[0]?.discovered_as).toBe("https://app.acme.test:443/");
    expect(discoveries[0]?.note).toContain("TLS handshake");
  });

  test("an endpoint lands with its method, scheme and path", async () => {
    const outcome = await record({
      operation_id: "op-endpoint-1",
      kind: "endpoint",
      url: "https://app.acme.test/v1/orders?page=2#top",
      method: "get",
      note: "Linked from the dashboard; returned a tenant-scoped list.",
    });

    expect(outcome.isError).toBe(false);
    // Method upper-cased, scheme lower-cased, port explicit — and the query and fragment
    // are deliberately NOT part of identity, so `?page=2` does not mint a second asset.
    expect(outcome.data["identity"]).toBe(
      "GET https://app.acme.test:443/v1/orders",
    );
    expect(outcome.data["created"]).toBe(true);

    const assetId = String(outcome.data["asset_id"]);
    const stored = (await storedAssets()).find((asset) => asset.id === assetId);
    expect(stored?.kind).toBe("endpoint");
    expect(stored?.method).toBe("GET");
    expect(stored?.scheme).toBe("https:");
    expect(stored?.path).toBe("/v1/orders");
    expect(stored?.host).toBe("app.acme.test");

    // The full URL, query string and all, survives on the discovery record.
    const discoveries = await discoveriesOf(assetId);
    expect(discoveries[0]?.discovered_as).toBe(
      "https://app.acme.test/v1/orders?page=2#top",
    );
  });

  test("an asset no in-scope entry would cover is recorded all the same", async () => {
    // The design's Non-goals, as a test rather than a sentence: ScopeWeaver refuses to
    // insert an out-of-scope asset, and that is deliberately not ported. There is no
    // scope authored on this target at all, so by the default-is-out rule this host is
    // covered by nothing — and it still lands.
    const outcome = await record({
      operation_id: "op-uncovered-1",
      kind: "host",
      url: "http://api.acme-cdn.test:80/",
      method: null,
      note: "Named in a CORS header on an in-scope host.",
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.data["created"]).toBe(true);
    const identities = (await storedAssets()).map((asset) => asset.identity);
    expect(identities).toContain("api.acme-cdn.test:80");
  });
});

/* ── The receipt, and the thing it is not ────────────────────────────────────────── */

describe("one operation, recorded once", () => {
  test("an exact retry returns the first result and writes nothing", async () => {
    const first = await record({
      operation_id: "op-retry",
      kind: "host",
      url: "https://retry.acme.test/",
      method: null,
      note: "Found in a certificate transparency log.",
    });
    expect(first.data["replayed"]).toBe(false);
    const assetId = String(first.data["asset_id"]);
    const before = await discoveriesOf(assetId);

    const retry = await record({
      operation_id: "op-retry",
      kind: "host",
      url: "https://retry.acme.test/",
      method: null,
      note: "Found in a certificate transparency log.",
    });

    expect(retry.isError).toBe(false);
    // The original result, byte for byte, with the one flag that says it is a replay.
    expect(retry.data["asset_id"]).toBe(assetId);
    expect(retry.data["identity"]).toBe(first.data["identity"]);
    expect(retry.data["created"]).toBe(first.data["created"]);
    expect(retry.data["discoveries"]).toBe(first.data["discoveries"]);
    expect(retry.data["replayed"]).toBe(true);

    // Nothing was written: `asset_discoveries` is keyed `(asset_id, operation_id)`, so a
    // replay that did write would be invisible here — which is why the count is read
    // rather than the row.
    expect(await discoveriesOf(assetId)).toHaveLength(before.length);
  });

  test("the same operation_id with different input is a conflict, and writes nothing", async () => {
    await record({
      operation_id: "op-conflict",
      kind: "host",
      url: "https://conflict.acme.test/",
      method: null,
      note: "First claim about this id.",
    });
    const before = (await storedAssets()).length;

    const second = await record({
      operation_id: "op-conflict",
      kind: "host",
      url: "https://other.acme.test/",
      method: null,
      note: "A different asset under the id already spent.",
    });

    // `failureMode: "return"` keeps it a tool result the worker can read and act on,
    // rather than an error that costs it the turn.
    expect(second.isError).toBe(true);
    expect(second.data["reason"]).toBe("conflict");
    expect(String(second.data["detail"])).toContain("op-conflict");
    // The transaction rolled back, so the second asset does not exist.
    expect((await storedAssets()).length).toBe(before);
    expect((await storedAssets()).map((asset) => asset.identity)).not.toContain(
      "other.acme.test:443",
    );
  });

  test("a new operation finding a known asset is provenance, not a replay", async () => {
    const first = await record({
      operation_id: "op-shared-1",
      kind: "host",
      url: "https://shared.acme.test/",
      method: null,
      note: "Seen in DNS.",
    });
    expect(first.data["created"]).toBe(true);
    expect(first.data["discoveries"]).toBe(1);

    // The same canonical asset, written three ways: a trailing dot and an explicit
    // default port both normalise onto the row above.
    const second = await record({
      operation_id: "op-shared-2",
      kind: "host",
      url: "https://SHARED.acme.test.:443/",
      method: null,
      note: "Seen again in a TLS SAN list.",
    });

    expect(second.isError).toBe(false);
    expect(second.data["asset_id"]).toBe(first.data["asset_id"]);
    // Neither created nor replayed: a different operation found a known thing, and both
    // facts are kept. Collapsing these two flags is how a reader comes to believe a
    // retry created something.
    expect(second.data["created"]).toBe(false);
    expect(second.data["replayed"]).toBe(false);
    expect(second.data["discoveries"]).toBe(2);

    const discoveries = await discoveriesOf(String(first.data["asset_id"]));
    expect(discoveries.map((row) => row.operation_id).sort()).toEqual([
      "op-shared-1",
      "op-shared-2",
    ]);
  });
});

/* ── Refusals a worker is meant to read ──────────────────────────────────────────── */

describe("what is refused", () => {
  test("a url that is not absolute is refused instructively, and nothing is written", async () => {
    const before = (await storedAssets()).length;
    const outcome = await record({
      operation_id: "op-bad-url",
      kind: "host",
      url: "app.acme.test",
      method: null,
      note: "A bare host name rather than a URL.",
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("invalid");
    // `assetIdentityOf`'s own sentence, which names the remedy rather than the rule.
    expect(String(outcome.data["detail"])).toContain("is not an absolute URL");
    expect(String(outcome.data["detail"])).toContain(
      "http://127.0.0.1:8080/login",
    );
    expect((await storedAssets()).length).toBe(before);
  });

  test("a host with a method is refused by the contract, before the store", async () => {
    const before = (await storedAssets()).length;
    const outcome = await record({
      operation_id: "op-host-with-method",
      kind: "host",
      url: "https://method.acme.test/",
      method: "GET",
      note: "A host cannot carry a method.",
    });

    expect(outcome.isError).toBe(true);
    // The cross-field check is on the wire schema, so this never reaches the store: the
    // text is the decoder's, not a refusal reason of ours.
    expect(outcome.text).toContain("method");
    expect((await storedAssets()).length).toBe(before);
  });

  test("an endpoint without a method is refused by the contract too", async () => {
    const outcome = await record({
      operation_id: "op-endpoint-no-method",
      kind: "endpoint",
      url: "https://method.acme.test/admin",
      method: null,
      note: "An endpoint needs a method.",
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("method");
  });

  test("an unknown kind is refused by the contract schema", async () => {
    // `AssetKind` stays `host | endpoint`. An early mockup raised a `service` kind and
    // the operator withdrew it, so a worker sending one should be told rather than have
    // it quietly coerced.
    const outcome = await record({
      operation_id: "op-service-kind",
      kind: "service",
      url: "https://service.acme.test:8443/",
      method: null,
      note: "Not a kind this build knows.",
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("kind");
  });
});

/* ── How a worker's parameters take "none" (optional nulls, 2026-11-27) ─────────────── */

describe("none values on the worker's tools", () => {
  const schemas = async () =>
    (
      (await rpc("tools/list", {})).body?.["result"] as {
        tools?: Array<{
          name: string;
          inputSchema: {
            properties: Record<string, { anyOf?: unknown[] }>;
            required?: string[];
          };
        }>;
      }
    )?.tools ?? [];

  test("record_observation reads assets: null exactly as leaving it out", async () => {
    // A worker must link at least one asset, so both are refused — by the handler's
    // instruction, not by the decoder: null is no longer a schema error.
    const observe = async (
      operationId: string,
      extra: Record<string, unknown>,
    ) =>
      outcomeOf(
        (
          await rpc("tools/call", {
            name: "record_observation",
            arguments: {
              ...multiCaseWireArgs({ operation_id: operationId }),
              ...extra,
            },
          })
        ).body,
      );
    const absentArgs = multiCaseWireArgs({
      operation_id: "op-none-assets-absent",
    });
    delete (absentArgs as Record<string, unknown>)["assets"];
    const absent = outcomeOf(
      (
        await rpc("tools/call", {
          name: "record_observation",
          arguments: absentArgs,
        })
      ).body,
    );
    const nulled = await observe("op-none-assets-null", { assets: null });
    expect(absent.data["reason"]).toBe("invalid");
    expect(nulled.text).not.toContain("Expected");
    expect(nulled.data["reason"]).toBe(absent.data["reason"]);
    expect(nulled.data["detail"]).toBe(absent.data["detail"]);
  });

  test("record_observation advertises assets as optional, null named once", async () => {
    const tool = (await schemas()).find(
      (each) => each.name === "record_observation",
    );
    expect(tool?.inputSchema.required ?? []).not.toContain("assets");
    expect(
      (tool?.inputSchema.properties["assets"]?.anyOf ?? []).filter(
        (branch) => JSON.stringify(branch) === '{"type":"null"}',
      ),
    ).toHaveLength(1);
  });

  test("record_asset's method keeps its own null: required, null for a host, and absent is refused", async () => {
    // Null is the host marker, paired with kind by the contract's cross-field check; an
    // endpoint that left it out must be told, not recorded as a host.
    const tool = (await schemas()).find((each) => each.name === "record_asset");
    expect(tool?.inputSchema.required ?? []).toContain("method");
    const absent = await record({
      operation_id: "op-none-method-absent",
      kind: "host",
      url: "https://none.acme.test/",
      note: "A host with its method left out rather than null.",
    });
    expect(absent.isError).toBe(true);
    expect(absent.text).toContain("method");
    // z.ai sends JSON null as the word "null": no HTTP method is spelled so, so it is the
    // host marker (operator, 2026-11-27) and the host is recorded.
    const word = await record({
      operation_id: "op-none-method-word",
      kind: "host",
      url: "https://none.acme.test/",
      method: " NULL ",
      note: "A host with the word null as its method.",
    });
    expect(word.isError).toBe(false);
    // And an endpoint that sends the word has sent no method: refused, not recorded.
    const endpoint = await record({
      operation_id: "op-none-method-word-endpoint",
      kind: "endpoint",
      url: "https://none.acme.test/login",
      method: "null",
      note: "An endpoint with the word null as its method.",
    });
    expect(endpoint.isError).toBe(true);
    expect(endpoint.text).toContain("method");
  });
});

/* ── The operation an endpoint carries (surface tree ST1) ────────────────────────── */

describe("the operation an asset carries, on the wire", () => {
  const GRAPHQL = "https://ops.acme.test/graphql";

  const surface = () =>
    runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.map(store.surfaceTree(BINDING.targetId), (nodes) =>
          nodes
            .map((node) => node.path)
            .filter((path) => path.includes("ops.acme.test")),
        ),
      ),
    );

  test("both tools advertise operation as optional — an object of protocol and key, or null — and say what a key looks like", async () => {
    const tools =
      (
        (await rpc("tools/list", {})).body?.["result"] as {
          tools?: Array<{
            name: string;
            description: string;
            inputSchema: {
              properties: Record<string, Record<string, unknown>>;
              required?: string[];
            };
          }>;
        }
      )?.tools ?? [];
    const asset = tools.find((each) => each.name === "record_asset");
    expect(asset?.inputSchema.required ?? []).not.toContain("operation");
    const advertised = asset?.inputSchema.properties["operation"];
    const branches = (advertised?.["anyOf"] ?? []) as Array<
      Record<string, unknown>
    >;
    expect(
      branches.filter((branch) => JSON.stringify(branch) === '{"type":"null"}'),
    ).toHaveLength(1);
    const object = branches.find((branch) => branch["type"] === "object") as
      | {
          properties: Record<string, Record<string, unknown>>;
          required: string[];
        }
      | undefined;
    expect(Object.keys(object?.properties ?? {}).sort()).toEqual([
      "key",
      "protocol",
    ]);
    expect([...(object?.required ?? [])].sort()).toEqual(["key", "protocol"]);
    expect(object?.properties["protocol"]?.["enum"]).toEqual([
      "rest",
      "graphql",
      "grpc",
      "jsonrpc",
      "mcp",
    ]);
    expect(String(advertised?.["description"])).toContain(
      "Mutation.refundOrder",
    );
    expect(asset?.description).toContain("Call this once per operation");
    // The same field on each asset link of an observation.
    expect(
      JSON.stringify(
        tools.find((each) => each.name === "record_observation")?.inputSchema
          .properties["assets"],
      ),
    ).toContain("/package.Service/Method");
  });

  test("record_asset records each operation under the one endpoint; null is the same as leaving it out; a key bit cannot read is refused with a valid one and nothing is written", async () => {
    const send = (
      operationId: string,
      operation: unknown,
      url: string = GRAPHQL,
    ) =>
      record({
        operation_id: operationId,
        kind: "endpoint",
        url,
        method: "POST",
        note: "The app's GraphQL endpoint.",
        ...(operation === undefined ? {} : { operation }),
      });
    const mutation = await send("op-operation-1", {
      protocol: "graphql",
      key: "Mutation.refundOrder",
    });
    expect(mutation.isError).toBe(false);
    expect(mutation.data["created"]).toBe(true);
    // Where it went, on the wire: the asset's node and the declared operation's.
    expect(mutation.data["node"]).toBe("POST ops.acme.test:443/graphql");
    expect(mutation.data["operation_node"]).toBe(
      "POST ops.acme.test:443/graphql graphql:Mutation.refundOrder",
    );
    const query = await send("op-operation-2", {
      protocol: "graphql",
      key: "Query.orders",
    });
    // The same asset: an operation is not a second endpoint.
    expect(query.data["asset_id"]).toBe(mutation.data["asset_id"]);
    expect(query.data["created"]).toBe(false);
    const nulled = await send("op-operation-3", null);
    expect(nulled.isError).toBe(false);
    expect(nulled.data["asset_id"]).toBe(mutation.data["asset_id"]);
    expect(nulled.data["node"]).toBe("POST ops.acme.test:443/graphql");
    expect("operation_node" in nulled.data).toBe(false);
    expect("operationNode" in nulled.data).toBe(false);

    const before = (await storedAssets()).length;
    const bad = await send(
      "op-operation-bad",
      { protocol: "graphql", key: "refundOrder" },
      "https://ops.acme.test/other",
    );
    expect(bad.isError).toBe(true);
    expect(bad.data["reason"]).toBe("invalid");
    expect(String(bad.data["detail"])).toContain(
      "operation: 'refundOrder' is not a GraphQL schema coordinate",
    );
    expect(String(bad.data["detail"])).toContain("Mutation.refundOrder");
    // A protocol off the list never reaches the store: the decoder names the list.
    const unknown = await send(
      "op-operation-soap",
      { protocol: "soap", key: "GetOrder" },
      "https://ops.acme.test/other",
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("graphql");
    expect((await storedAssets()).length).toBe(before);

    expect(await surface()).toEqual([
      "ops.acme.test:443",
      "ops.acme.test:443/graphql",
      "POST ops.acme.test:443/graphql",
      "POST ops.acme.test:443/graphql graphql:Mutation",
      "POST ops.acme.test:443/graphql graphql:Mutation.refundOrder",
      "POST ops.acme.test:443/graphql graphql:Query",
      "POST ops.acme.test:443/graphql graphql:Query.orders",
    ]);
  });

  test("record_observation takes an operation on each asset link, and a bad key refuses the observation naming the entry", async () => {
    const observe = async (operationId: string, assets: unknown[]) =>
      outcomeOf(
        (
          await rpc("tools/call", {
            name: "record_observation",
            arguments: multiCaseWireArgs({
              operation_id: operationId,
              outcome: "negative",
              assets,
              node: "ops.acme.test:443",
            }),
          })
        ).body,
      );
    const RPC = "https://ops.acme.test/rpc";
    const refused = await observe("op-operation-obs-bad", [
      { url: RPC, method: "POST", relation: "tested", operation: null },
      {
        url: RPC,
        method: "POST",
        relation: "tested",
        operation: { protocol: "jsonrpc", key: "orders refund" },
      },
    ]);
    expect(refused.isError).toBe(true);
    expect(String(refused.data["detail"])).toContain(
      "assets[1].operation: 'orders refund' is not a JSON-RPC method",
    );
    expect(await surface()).not.toContain("ops.acme.test:443/rpc");

    const recorded = await observe("op-operation-obs", [
      {
        url: RPC,
        method: "POST",
        relation: "tested",
        operation: { protocol: "jsonrpc", key: "orders.refund" },
      },
      {
        url: RPC,
        method: "POST",
        relation: "tested",
        operation: { protocol: "jsonrpc", key: "orders.list" },
      },
    ]);
    expect(recorded.isError).toBe(false);
    // One endpoint linked, whatever it carried: the result is the asset link's, unchanged.
    expect(recorded.data["assets"]).toHaveLength(1);
    expect((await surface()).filter((path) => path.includes("/rpc"))).toEqual([
      "ops.acme.test:443/rpc",
      "POST ops.acme.test:443/rpc",
      "POST ops.acme.test:443/rpc jsonrpc:orders",
      "POST ops.acme.test:443/rpc jsonrpc:orders.list",
      "POST ops.acme.test:443/rpc jsonrpc:orders.refund",
    ]);
  });
});

/* ── Reading back what the hunt has found ────────────────────────────────────────── */

/* ── What the tool tells the agent about scope ───────────────────────────────────── */

/**
 * D9's last sentence: "the tool reports the asset's scope state in its result, so an
 * agent that records an out-of-scope host is told so immediately rather than finding out
 * never."
 *
 * Nothing asserted it on the tool path. `RecordAssetResult` carries `scopeState` and
 * `scopeDetail` for exactly this, and a handler that returned the constants `out` and
 * "not covered by any in-scope entry" passed the whole suite — which would tell every
 * agent that everything it records is outside the client's estate, on every target,
 * forever. So both directions are asserted here, through HTTP, against a real scope
 * authored by the only writer that may author one.
 */
describe("the scope state in the result", () => {
  beforeAll(async () => {
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.gen(function* () {
          const operator = {
            callerScope: operatorScope(BINDING.targetId),
            targetId: BINDING.targetId,
          };
          yield* store.addScopeEntry(operator, {
            effect: "in",
            kind: "subtree",
            value: "acme.test",
            source: "operator",
          });
          yield* store.addScopeEntry(operator, {
            effect: "out",
            kind: "host",
            value: "blog.acme.test",
            source: "operator",
          });
        }),
      ),
    );
  });

  test("an asset an entry covers comes back in scope, naming the entry", async () => {
    const outcome = await record({
      operation_id: "op-scope-in",
      kind: "host",
      url: "https://portal.acme.test:443/",
      method: null,
      note: "A subdomain of the authorized apex.",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["scope_state"]).toBe("in");
    // The sentence, from the same renderer the prompt block and the screen use, so the
    // agent is told *what* decided it rather than one word.
    expect(outcome.data["scope_detail"]).toBe(
      "in scope: acme.test and every subdomain",
    );
  });

  test("an asset an out entry names comes back out, and is still recorded", async () => {
    const outcome = await record({
      operation_id: "op-scope-out",
      kind: "endpoint",
      url: "https://blog.acme.test/wp-login.php",
      method: "get",
      note: "A login form on the host the programme excludes.",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["scope_state"]).toBe("out");
    expect(outcome.data["scope_detail"]).toBe(
      "explicitly out of scope: blog.acme.test (that host only)",
    );
    // Out is a label and never a gate: the row is in the file.
    const identities = (await storedAssets()).map((asset) => asset.identity);
    expect(identities).toContain("GET https://blog.acme.test:443/wp-login.php");
  });

  test("an asset nothing covers says so, and does not say it was denied", async () => {
    const outcome = await record({
      operation_id: "op-scope-uncovered",
      kind: "host",
      url: "https://partner-cdn.test:443/",
      method: null,
      note: "Named in a CORS header.",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["scope_state"]).toBe("out");
    /*
     * The wording is load-bearing. "Nothing covers this yet" is a fact about the scope;
     * "you were denied" would be a fact about the call, and this call succeeded. An agent
     * that read the second would stop recording the discoveries the operator most needs.
     */
    expect(outcome.data["scope_detail"]).toBe(
      "not covered by any in-scope entry; recorded for the operator to review",
    );
    expect(String(outcome.data["scope_detail"])).not.toContain("denied");
  });

  test("a hand label beats the entries here too, from the one ladder", async () => {
    // Promotion is an operator act over the browser API; what is asserted here is that
    // the tool's answer comes off the same ladder, so the agent and the screen cannot
    // disagree about one asset.
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.setHostScopeLabel(
          {
            callerScope: operatorScope(BINDING.targetId),
            targetId: BINDING.targetId,
          },
          { host: "blog.acme.test", state: "in", reason: "carved out by hand" },
        ),
      ),
    );
    const outcome = await record({
      operation_id: "op-scope-promoted",
      kind: "endpoint",
      url: "https://blog.acme.test/xmlrpc.php",
      method: "post",
      note: "Found after the operator promoted the host.",
    });
    expect(outcome.data["scope_state"]).toBe("in");
    expect(outcome.data["scope_detail"]).toContain(
      "in scope, set by hand on blog.acme.test",
    );
    // And it says which typed entry the label beat, which is what `overrode` is for.
    expect(outcome.data["scope_detail"]).toContain(
      "overriding blog.acme.test (that host only)",
    );
  });
});

describe("list_assets", () => {
  const list = async (): Promise<ToolOutcome> =>
    outcomeOf(
      (await rpc("tools/call", { name: "list_assets", arguments: {} })).body,
    );

  const rowsOf = (
    outcome: ToolOutcome,
  ): ReadonlyArray<Record<string, unknown>> =>
    outcome.data["assets"] as ReadonlyArray<Record<string, unknown>>;

  test("it is offered to a worker and takes no arguments", async () => {
    const tools = (
      (await rpc("tools/list", {})).body?.["result"] as {
        tools?: Array<{
          name: string;
          description: string;
          inputSchema: { properties?: Record<string, unknown> };
        }>;
      }
    )?.tools;
    const tool = tools?.find((listed) => listed.name === "list_assets");
    expect(tool).toBeDefined();
    // `Tool.EmptyParams`: there is no filter and no cursor, so there is nothing to send.
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual([]);
    // D10, in the words the agent reads.
    expect(tool?.description).toContain("Nothing is withheld from this list");
  });

  test("a worker reads back everything recorded, including what no entry covers", async () => {
    const outcome = await list();
    expect(outcome.isError).toBe(false);
    const assets = rowsOf(outcome);

    // `total` is the length of the list beside it, not a separate count that could drift.
    expect(outcome.data["total"]).toBe(assets.length);
    expect(assets.length).toBe((await storedAssets()).length);

    const identities = assets.map((asset) => String(asset["identity"]));
    /*
     * Recorded earlier in this file: a host, an endpoint, and the host that no in-scope
     * entry covers.
     *
     * D10 is that the third is returned like the others rather than silently dropped.
     * ScopeWeaver's `GetByIDsInScope` removes out-of-scope ids from a read so "an agent
     * cannot reach out-of-scope assets by id", and *silently* is the problem: an agent
     * that cannot see a host it already found will find it again, and again, because
     * nothing tells it the host is known.
     */
    expect(identities).toContain("app.acme.test:443");
    expect(identities).toContain("GET https://app.acme.test:443/v1/orders");
    expect(identities).toContain("api.acme-cdn.test:80");
  });

  test("each row carries the identity's parts and how it came to be known", async () => {
    const assets = rowsOf(await list());
    const endpoint = assets.find(
      (asset) =>
        asset["identity"] === "GET https://app.acme.test:443/v1/orders",
    );
    expect(endpoint?.["kind"]).toBe("endpoint");
    // The parts sit beside the identity rather than being re-parsed from it, so a reader
    // never has to split a string to answer "which host is this".
    expect(endpoint?.["host"]).toBe("app.acme.test");
    expect(endpoint?.["port"]).toBe(443);
    expect(endpoint?.["method"]).toBe("GET");
    expect(endpoint?.["path"]).toBe("/v1/orders");
    // The provenance aggregate: the attempt that found it first, taken from the
    // credential and not from anything the model sent.
    expect(endpoint?.["first_attempt_id"]).toBe(BINDING.attemptId);
    expect(endpoint?.["discoveries"]).toBe(1);

    const host = assets.find(
      (asset) => asset["identity"] === "app.acme.test:443",
    );
    expect(host?.["kind"]).toBe("host");
    // A host has no method and no path, and the row says so rather than omitting them.
    expect(host?.["method"]).toBeNull();
    expect(host?.["path"]).toBeNull();
  });

  test("every row says whether the scope covers it, and what decided it", async () => {
    /*
     * The other half of D10, and the half that was missing.
     *
     * "Returning the row with its label costs one field and removes the rediscovery
     * loop" — and without the label the read is worse than the silent filter it argues
     * against: an agent can see the host, cannot see that the operator excluded it, and
     * goes on to test it. The wire shape carried no scope field at all, so this is the
     * assertion that keeps it there.
     *
     * The three states come from the scope authored above: an entry, an `out` entry
     * beaten by a hand label, and nothing at all.
     */
    const assets = rowsOf(await list());
    const stateOf = (identity: string) =>
      assets.find((asset) => asset["identity"] === identity);

    const covered = stateOf("portal.acme.test:443");
    expect(covered?.["scope_state"]).toBe("in");
    expect(covered?.["scope_detail"]).toBe(
      "in scope: acme.test and every subdomain",
    );

    const uncovered = stateOf("api.acme-cdn.test:80");
    expect(uncovered?.["scope_state"]).toBe("out");
    expect(uncovered?.["scope_detail"]).toContain(
      "not covered by any in-scope entry",
    );

    // The hand label outranks the typed entry here exactly as it does on the write and
    // on the screen, because all three read the one ladder.
    const promoted = stateOf("GET https://blog.acme.test:443/wp-login.php");
    expect(promoted?.["scope_state"]).toBe("in");
    expect(promoted?.["scope_detail"]).toContain(
      "in scope, set by hand on blog.acme.test",
    );

    // Nothing is withheld on account of any of it: every stored asset is in the answer.
    expect(assets).toHaveLength((await storedAssets()).length);
  });

  test("an asset two operations found is one row carrying both discoveries", async () => {
    const assets = rowsOf(await list());
    const shared = assets.filter(
      (asset) => asset["identity"] === "shared.acme.test:443",
    );
    // One row, two discoveries — not two rows. The merge is what canonical identity is
    // for, and the count is what keeps the merge visible rather than lossy.
    expect(shared).toHaveLength(1);
    expect(shared[0]?.["discoveries"]).toBe(2);
  });

  test("each row names the observations that tested it, newest first with their outcome, five and a count, and the ones that used it (goal port G1)", async () => {
    const observe = (n: number, assets: Record<string, unknown>[]) =>
      rpc("tools/call", {
        name: "record_observation",
        arguments: multiCaseWireArgs({
          operation_id: `op-linked-${String(n)}`,
          outcome: n === 6 ? "negative" : "positive",
          assets,
          node: "coverage.acme.test:443",
        }),
      });
    const coverage = "https://coverage.acme.test/api/items";
    for (let n = 1; n <= 6; n += 1)
      await observe(n, [{ url: coverage, method: "GET", relation: "tested" }]);
    await observe(7, [{ url: coverage, method: "GET", relation: "used" }]);
    // A login every test needs: seven `used` links, bounded and counted the same (G2, L5).
    const login = "https://coverage.acme.test/login";
    for (let n = 8; n <= 14; n += 1)
      await observe(n, [{ url: login, method: "POST", relation: "used" }]);
    const row = rowsOf(await list()).find(
      (asset) =>
        asset["identity"] === "GET https://coverage.acme.test:443/api/items",
    );
    const tested = row?.["tested_by"] as {
      observation_id: string;
      outcome: string;
    }[];
    expect(tested).toHaveLength(5);
    // Newest first: the sixth (negative) leads, the first is the one counted.
    expect(tested[0]?.outcome).toBe("negative");
    const ids = tested.map((each) => each.observation_id);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(row?.["tested_by_more"]).toBe(1);
    expect(row?.["used_by"]).toHaveLength(1);
    expect(row?.["used_by_more"]).toBe(0);
    const used = rowsOf(await list()).find(
      (asset) =>
        asset["identity"] === "POST https://coverage.acme.test:443/login",
    );
    expect(used?.["used_by"]).toHaveLength(5);
    expect(used?.["used_by_more"]).toBe(2);
    expect(used?.["tested_by_more"]).toBe(0);
    // An asset nothing linked has empty lists.
    const plain = rowsOf(await list()).find(
      (asset) => asset["identity"] === "shared.acme.test:443",
    );
    expect(plain?.["tested_by"]).toEqual([]);
    expect(plain?.["used_by"]).toEqual([]);
  });

  test("a rolled-back operation left nothing for the list to show", async () => {
    const identities = rowsOf(await list()).map((asset) =>
      String(asset["identity"]),
    );
    // The reused operation id earlier in this file was refused as a conflict, and its
    // transaction rolled back. The asset it would have created is not here.
    expect(identities).not.toContain("other.acme.test:443");
    // Nor is the one whose URL could not be parsed into an identity at all.
    expect(
      identities.filter((identity) => identity.startsWith("app.acme.test:443")),
    ).toHaveLength(1);
  });
});
