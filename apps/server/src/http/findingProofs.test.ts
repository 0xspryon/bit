/**
 * A finding's proofs on disk, and the one read the page makes into them (findings loop
 * F6b-2, A14 P1/P7): only a file the accepted report listed, only inside that finding's own
 * proofs folder by real path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FINDING_PROOF_READ_MAX_BYTES, proofRequestOf } from "@bit/contracts";

import {
  proofsOnDisk,
  readLocatedProof,
  readProofFile,
  type StoredProofs,
} from "./findingProofs";

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

/** A target folder with F-1's proofs copied, and a secret beside them. */
const world = () => {
  const root = mkdtempSync(join(tmpdir(), "bit-finding-proofs-"));
  roots.push(root);
  const folder = join(root, "findings", "F-1", "proofs");
  mkdirSync(join(folder, "nested"), { recursive: true });
  writeFileSync(join(folder, "req-5012.http"), "GET /api/v2/invoices/inv_8790");
  writeFileSync(join(folder, "nested", "185.txt"), "HTTP/1.1 200 OK");
  writeFileSync(join(root, "secret.txt"), "the operator's own file");
  const stored: StoredProofs = {
    folder,
    copiedAt: 1_000,
    files: ["req-5012.http", "nested/185.txt"],
    cited: ["req-5012", "185"],
  };
  return { root, folder, stored };
};

const refusal = (stored: StoredProofs, name: string): string | undefined => {
  const read = readProofFile("F-1", stored, name);
  return read._tag === "refused" ? read.reason : undefined;
};

describe("a finding's proofs on disk (A14 P1, P7)", () => {
  test("copied: each listed file with its size and the request its name shows", () => {
    const { stored, folder } = world();
    expect(proofsOnDisk(stored)).toEqual({
      folder,
      state: "copied",
      files: [
        {
          name: "req-5012.http",
          size: 29,
          present: true,
          requestId: "req-5012",
          // No "HTTP/1.1": not a request line, so nothing is said of it.
          exchange: null,
        },
        {
          name: "nested/185.txt",
          size: 15,
          present: true,
          requestId: "185",
          exchange: { method: null, path: null, status: 200 },
        },
      ],
    });
  });

  test("a row's exchange is read from the file's own content, never from its name; none for a file that is not there or leads out", () => {
    const { stored, root, folder } = world();
    writeFileSync(
      join(folder, "req-5012.http"),
      "GET /api/v2/invoices/inv_8790 HTTP/1.1\r\nHost: a.test\r\n\r\nHTTP/1.1 403 Forbidden\r\n\r\n{}",
    );
    writeFileSync(join(root, "secret.txt"), "GET /secret HTTP/1.1");
    symlinkSync(join(root, "secret.txt"), join(folder, "out.http"));
    const files = [...stored.files, "out.http", "gone.http"];
    expect(
      proofsOnDisk({ ...stored, files }).files.map((each) => each.exchange),
    ).toEqual([
      { method: "GET", path: "/api/v2/invoices/inv_8790", status: 403 },
      { method: null, path: null, status: 200 },
      null,
      null,
    ]);
  });

  test("a file longer than what is read says no exchange: a second one may stand past the cut (R1-L2)", () => {
    const { stored, folder } = world();
    const first = "GET /first HTTP/1.1\n\nHTTP/1.1 200 OK\n\n";
    const exchange = (length: number) => {
      writeFileSync(
        join(folder, "req-5012.http"),
        first + "a".repeat(length - first.length),
      );
      return proofsOnDisk(stored).files[0]?.exchange;
    };
    expect(exchange(FINDING_PROOF_READ_MAX_BYTES)).toEqual({
      method: "GET",
      path: "/first",
      status: 200,
    });
    expect(exchange(FINDING_PROOF_READ_MAX_BYTES + 1)).toBeNull();
  });

  test("missing: the folder was moved; every row stays, none present", () => {
    const { stored, root, folder } = world();
    renameSync(folder, join(root, "moved"));
    const view = proofsOnDisk(stored);
    expect(view.state).toBe("missing");
    expect(
      view.files.map((each) => `${each.name}:${String(each.present)}`),
    ).toEqual(["req-5012.http:false", "nested/185.txt:false"]);
  });

  test("not copied yet: accepted, the copy not marked done", () => {
    const { stored } = world();
    expect(proofsOnDisk({ ...stored, copiedAt: null }).state).toBe(
      "not_copied",
    );
  });

  test("a proofs folder that is a link is not the finding's own: read as missing", () => {
    const { stored, root, folder } = world();
    renameSync(folder, join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), folder);
    expect(proofsOnDisk(stored).state).toBe("missing");
    expect(refusal(stored, "req-5012.http")).toBe("missing");
  });

  test("one file gone: the folder stands, that row is not present", () => {
    const { stored, folder } = world();
    rmSync(join(folder, "req-5012.http"));
    const view = proofsOnDisk(stored);
    expect(view.state).toBe("copied");
    expect(view.files[0]?.present).toBe(false);
    expect(refusal(stored, "req-5012.http")).toBe("missing");
  });
});

describe("reading one proof file (A14 P1): the path rule", () => {
  test("a listed file inside the folder is read, sub-folders included", () => {
    const { stored } = world();
    expect(readProofFile("F-1", stored, "req-5012.http")).toEqual({
      _tag: "read",
      view: {
        name: "req-5012.http",
        size: 29,
        content: "GET /api/v2/invoices/inv_8790",
        shownBytes: 29,
        truncated: false,
      },
    });
    const nested = readProofFile("F-1", stored, "nested/185.txt");
    expect(nested._tag === "read" && nested.view.content).toBe(
      "HTTP/1.1 200 OK",
    );
  });

  test("a name with '..', an absolute one, an empty part or a NUL is refused before anything is read", () => {
    const { stored, root } = world();
    // Even when the store were to list them: the shape alone refuses.
    const listed = (name: string): StoredProofs => ({
      ...stored,
      files: [...stored.files, name],
    });
    for (const name of [
      "../../../secret.txt",
      "nested/../../../../secret.txt",
      join(root, "secret.txt"),
      "C:/secret.txt",
      "nested//185.txt",
      "",
      "req-5012.http\0",
    ])
      expect(`${name}: ${String(refusal(listed(name), name))}`).toBe(
        `${name}: not_a_proof`,
      );
  });

  test("a file the accepted report did not list is refused, even inside the folder", () => {
    const { stored, folder } = world();
    writeFileSync(join(folder, "planted.txt"), "not a proof");
    expect(refusal(stored, "planted.txt")).toBe("not_a_proof");
  });

  test("a listed name that is a link leading out of the folder is refused by real path", () => {
    const { stored, folder, root } = world();
    rmSync(join(folder, "req-5012.http"));
    symlinkSync(join(root, "secret.txt"), join(folder, "req-5012.http"));
    expect(refusal(stored, "req-5012.http")).toBe("outside");
    // A link on the way does the same.
    rmSync(join(folder, "nested"), { recursive: true });
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "185.txt"), "outside");
    symlinkSync(join(root, "out"), join(folder, "nested"));
    expect(refusal(stored, "nested/185.txt")).toBe("outside");
    // And the listing does not show them as proofs either: the page's rows and the route
    // go by one check.
    expect(proofsOnDisk(stored).files.map((each) => each.present)).toEqual([
      false,
      false,
    ]);
  });

  test("a link to a sibling inside the folder is read, and its row says it is there", () => {
    const { stored, folder } = world();
    rmSync(join(folder, "req-5012.http"));
    symlinkSync(
      join(folder, "nested", "185.txt"),
      join(folder, "req-5012.http"),
    );
    const read = readProofFile("F-1", stored, "req-5012.http");
    expect(read._tag === "read" && read.view.content).toBe("HTTP/1.1 200 OK");
    expect(proofsOnDisk(stored).files[0]?.present).toBe(true);
  });

  test("a listed file that cannot be opened is missing, to the route and to the page's row (F6b-2 review 1, L1)", () => {
    // Root opens anything: the case cannot be made there.
    if (process.getuid?.() === 0) return;
    const { stored, folder } = world();
    chmodSync(join(folder, "req-5012.http"), 0o000);
    try {
      const read = readProofFile("F-1", stored, "req-5012.http");
      expect(read._tag === "refused" && [read.reason, read.detail]).toEqual([
        "missing",
        "req-5012.http cannot be read in F-1's proofs folder.",
      ]);
      const view = proofsOnDisk(stored);
      expect(view.state).toBe("copied");
      expect(
        view.files.map((each) => `${each.name}:${String(each.present)}`),
      ).toEqual(["req-5012.http:false", "nested/185.txt:true"]);
      expect(view.files[0]?.size).toBeNull();
    } finally {
      chmodSync(join(folder, "req-5012.http"), 0o600);
    }
  });

  test("a listed name that is not a regular file — a FIFO, a folder — is missing before anything is opened (F6b-2 review 1, L7)", () => {
    const { stored, folder } = world();
    // A FIFO with no writer: opening it to read would block the whole server.
    rmSync(join(folder, "req-5012.http"));
    const made = Bun.spawnSync(["mkfifo", join(folder, "req-5012.http")]);
    expect(made.exitCode).toBe(0);
    rmSync(join(folder, "nested"), { recursive: true });
    mkdirSync(join(folder, "nested", "185.txt"), { recursive: true });
    for (const name of ["req-5012.http", "nested/185.txt"]) {
      const read = readProofFile("F-1", stored, name);
      expect(
        `${name}: ${read._tag === "refused" ? `${read.reason}: ${read.detail}` : "read"}`,
      ).toBe(`${name}: missing: ${name} is not a file in F-1's proofs folder.`);
    }
    expect(proofsOnDisk(stored).files.map((each) => each.present)).toEqual([
      false,
      false,
    ]);
  });

  test("the finding's own folder is the anchor: one that is a link to another tree is not read (F6b-2 review 1, n2)", () => {
    const { stored, root } = world();
    // findings/F-1 becomes a link to a tree that holds a real proofs/ of the same names.
    renameSync(join(root, "findings", "F-1"), join(root, "another-tree"));
    symlinkSync(join(root, "another-tree"), join(root, "findings", "F-1"));
    expect(refusal(stored, "req-5012.http")).toBe("missing");
    const view = proofsOnDisk(stored);
    expect(view.state).toBe("missing");
    expect(view.files.map((each) => each.present)).toEqual([false, false]);
  });

  test("a long capture is read up to the cap and says it was cut", () => {
    const { stored, folder } = world();
    writeFileSync(
      join(folder, "req-5012.http"),
      "x".repeat(FINDING_PROOF_READ_MAX_BYTES + 10),
    );
    const read = readProofFile("F-1", stored, "req-5012.http");
    expect(
      read._tag === "read" && [
        read.view.content.length,
        read.view.shownBytes,
        read.view.size,
        read.view.truncated,
      ],
    ).toEqual([
      FINDING_PROOF_READ_MAX_BYTES,
      FINDING_PROOF_READ_MAX_BYTES,
      FINDING_PROOF_READ_MAX_BYTES + 10,
      true,
    ]);
  });

  test("the cut is counted in bytes and never splits a character (F6b-2 review 1, n6)", () => {
    const { stored, folder } = world();
    // Two bytes a character: the cap holds half as many characters as bytes.
    writeFileSync(
      join(folder, "req-5012.http"),
      "é".repeat(FINDING_PROOF_READ_MAX_BYTES),
    );
    const even = readProofFile("F-1", stored, "req-5012.http");
    expect(
      even._tag === "read" && [
        even.view.shownBytes,
        even.view.content.length,
        even.view.truncated,
      ],
    ).toEqual([
      FINDING_PROOF_READ_MAX_BYTES,
      FINDING_PROOF_READ_MAX_BYTES / 2,
      true,
    ]);
    // A character that straddles the cap is left out whole: one byte in, two or three out.
    for (const [last, bytes] of [
      ["é", 2],
      ["€", 3],
      ["😀", 4],
    ] as const) {
      writeFileSync(
        join(folder, "req-5012.http"),
        `${"x".repeat(FINDING_PROOF_READ_MAX_BYTES - 1)}${last}tail`,
      );
      const read = readProofFile("F-1", stored, "req-5012.http");
      expect(
        read._tag === "read" && [
          bytes,
          read.view.shownBytes,
          read.view.content.length,
          read.view.content.includes("\uFFFD"),
          read.view.truncated,
        ],
      ).toEqual([
        bytes,
        FINDING_PROOF_READ_MAX_BYTES - 1,
        FINDING_PROOF_READ_MAX_BYTES - 1,
        false,
        true,
      ]);
    }
    // A whole file is never trimmed, whatever its last bytes are.
    writeFileSync(
      join(folder, "req-5012.http"),
      Buffer.from([0x78, 0xe2, 0x82]),
    );
    const whole = readProofFile("F-1", stored, "req-5012.http");
    expect(
      whole._tag === "read" && [whole.view.shownBytes, whole.view.truncated],
    ).toEqual([3, false]);
  });

  test("a file found and then gone before it is opened is missing, never a failure (F6b-2 review 2, L2 a)", () => {
    const { folder } = world();
    // What the check answered a moment ago: a regular file of 29 bytes. It is removed
    // before the open — the window between the two that no request can hold open.
    const real = join(folder, "req-5012.http");
    rmSync(real);
    expect(readLocatedProof("F-1", "req-5012.http", real, 29)).toEqual({
      _tag: "refused",
      reason: "missing",
      detail: "req-5012.http cannot be read in F-1's proofs folder.",
    });
    // Swapped for a folder since: the open succeeds and the read fails, answered the same.
    mkdirSync(real);
    expect(readLocatedProof("F-1", "req-5012.http", real, 29)._tag).toBe(
      "refused",
    );
  });
});

describe("the request a proof file shows, by its name", () => {
  test("named after a cited id, or holding exactly one; never a guess between two", () => {
    const cited = ["req-5010", "req-5012", "185"];
    expect(proofRequestOf("req-5012.http", cited)).toBe("req-5012");
    expect(proofRequestOf("nested/185.txt", cited)).toBe("185");
    expect(proofRequestOf("req-5012-response.txt", cited)).toBe("req-5012");
    expect(proofRequestOf("185_body.json", cited)).toBe("185");
    expect(proofRequestOf("req-5010-and-req-5012.txt", cited)).toBeNull();
    expect(proofRequestOf("summary.md", cited)).toBeNull();
    // A cited id inside a longer number is not that id.
    expect(proofRequestOf("1850.txt", cited)).toBeNull();
  });
});
