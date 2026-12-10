/**
 * A finding's proofs on disk, and the one read the page makes into them (findings loop
 * F6b-2, A14 P1/P7): only a file the accepted report listed, only inside that finding's own
 * proofs folder by real path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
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
        },
        { name: "nested/185.txt", size: 15, present: true, requestId: "185" },
      ],
    });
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
    // And the listing does not show their sizes as proofs either.
    expect(proofsOnDisk(stored).files.map((each) => each.present)).toEqual([
      false,
      true,
    ]);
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
        read.view.size,
        read.view.truncated,
      ],
    ).toEqual([
      FINDING_PROOF_READ_MAX_BYTES,
      FINDING_PROOF_READ_MAX_BYTES + 10,
      true,
    ]);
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
