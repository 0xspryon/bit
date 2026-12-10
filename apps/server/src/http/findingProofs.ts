/**
 * A finding's proofs on disk (findings loop F6b-2, A14 P1/P7): how its folder stands, and
 * one file's content for the page.
 *
 * Proofs live with the finding: when a report is accepted, bit copies the files its worker
 * cited into `findings/<F-n>/proofs/`, so the finding does not depend on its attempt
 * (F6b-1). The page lists them and opens one on a click. The read is the one place the
 * browser reaches into the target's folder, so it is held to a narrow rule, checked here
 * and nowhere else:
 *
 * - **only a file the accepted report listed**: the name must be one of the submission's
 *   stored `proof_files`, so no name the browser makes up is ever a path;
 * - **only inside that finding's own proofs folder, by real path**: the folder must be a
 *   folder of its own, not a link, and the file's real path must sit inside the folder's
 *   real path — a link in the folder that leads out of it is refused, as is a name with
 *   `..` or an absolute one, before anything is touched;
 * - **a regular file**, read up to {@link FINDING_PROOF_READ_MAX_BYTES}.
 *
 * Plain synchronous filesystem reads: never inside a transaction (AGENTS.md).
 */
import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";

import {
  FINDING_PROOF_READ_MAX_BYTES,
  proofRequestOf,
  type FindingProofContentView,
  type FindingProofsView,
} from "@bit/contracts";

/** A finding's proofs as the store recorded them (`findingProofs`). */
export interface StoredProofs {
  readonly folder: string;
  readonly copiedAt: number | null;
  readonly files: readonly string[];
  readonly cited: readonly string[];
}

/** Whether a path is a directory of its own on disk: there, and not a link. */
const ownFolder = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

/** A regular file's size, not following a link; null for anything else or nothing. */
const fileSize = (path: string): number | null => {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
};

/** A finding's proofs as they stand on disk now: the page's Proofs block. */
export const proofsOnDisk = (stored: StoredProofs): FindingProofsView => {
  const there = ownFolder(stored.folder);
  const state =
    stored.copiedAt === null ? "not_copied" : there ? "copied" : "missing";
  return {
    folder: stored.folder,
    state,
    files: stored.files.map((name) => {
      const size =
        there && safeName(name) ? fileSize(join(stored.folder, name)) : null;
      return {
        name,
        size,
        present: size !== null,
        requestId: proofRequestOf(name, stored.cited),
      };
    }),
  };
};

/** A name that is a relative path with no `..`, no empty part and no NUL. */
const safeName = (name: string): boolean =>
  name !== "" &&
  !name.includes("\0") &&
  !isAbsolute(name) &&
  !/^[A-Za-z]:/u.test(name) &&
  !name.split(/[\\/]/u).some((part) => part === ".." || part === "");

/** Why a proof file cannot be read, in the operator's words. */
export type ProofReadRefusal = {
  readonly reason: "not_a_proof" | "outside" | "missing";
  readonly detail: string;
};

/**
 * One proof file of a finding, read by the rule in this module's header. Answers its
 * content, or why it is refused.
 */
export const readProofFile = (
  findingId: string,
  stored: StoredProofs,
  name: string,
):
  | { readonly _tag: "read"; readonly view: FindingProofContentView }
  | ({ readonly _tag: "refused" } & ProofReadRefusal) => {
  if (!safeName(name) || !stored.files.includes(name))
    return {
      _tag: "refused",
      reason: "not_a_proof",
      detail: `'${name}' is not one of ${findingId}'s proof files.`,
    };
  if (!ownFolder(stored.folder))
    return {
      _tag: "refused",
      reason: "missing",
      detail: `${findingId}'s proofs folder is not on disk at ${stored.folder}, or is not a folder of its own.`,
    };
  const path = join(stored.folder, name);
  let real: string;
  let realFolder: string;
  try {
    realFolder = realpathSync(stored.folder);
    real = realpathSync(path);
  } catch {
    return {
      _tag: "refused",
      reason: "missing",
      detail: `${name} is not in ${findingId}'s proofs folder any more.`,
    };
  }
  if (!real.startsWith(`${realFolder}${sep}`))
    return {
      _tag: "refused",
      reason: "outside",
      detail: `${name} leads outside ${findingId}'s proofs folder: it is not read.`,
    };
  const size = (() => {
    try {
      const stat = statSync(real);
      return stat.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  })();
  if (size === null)
    return {
      _tag: "refused",
      reason: "missing",
      detail: `${name} is not a file in ${findingId}'s proofs folder.`,
    };
  const length = Math.min(size, FINDING_PROOF_READ_MAX_BYTES);
  const buffer = Buffer.alloc(length);
  const handle = openSync(real, "r");
  let read = 0;
  try {
    while (read < length) {
      const got = readSync(handle, buffer, read, length - read, read);
      if (got === 0) break;
      read += got;
    }
  } finally {
    closeSync(handle);
  }
  return {
    _tag: "read",
    view: {
      name,
      size,
      content: buffer.subarray(0, read).toString("utf8"),
      truncated: size > read,
    },
  };
};
