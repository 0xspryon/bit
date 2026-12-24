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
 * - **only inside that finding's own proofs folder, by real path**: the finding's folder
 *   and its `proofs/` must each be a folder of its own, not a link, and the file's real
 *   path must sit inside the folder's real path — a link in the folder that leads out of
 *   it is refused, as is a name with `..` or an absolute one, before anything is touched;
 * - **a regular file this process can read**, checked before it is opened, read up to
 *   {@link FINDING_PROOF_READ_MAX_BYTES} and cut on a character boundary. Anything else
 *   under a listed name — a folder, a FIFO, a file that cannot be opened — is *missing*,
 *   to the page's rows and to the route alike.
 *
 * Plain synchronous filesystem reads: never inside a transaction (AGENTS.md).
 */
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

import {
  FINDING_PROOF_READ_MAX_BYTES,
  parseHttpCapture,
  proofRequestOf,
  type FindingProofFileView,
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

/**
 * Whether a finding's proofs folder is its own (F6b-2 review 1, n2): `proofs/` a real
 * folder, inside a finding folder (`findings/<F-n>`) that is a real folder too. Anchoring
 * on `proofs/` alone read another tree when the finding's folder was a link to it.
 */
const ownProofsFolder = (folder: string): boolean =>
  ownFolder(dirname(folder)) && ownFolder(folder);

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
 * Where one listed proof file is, by this module's rule, or why it is not read: the one
 * check behind both the page's rows and the route's read, so the two never disagree
 * (F6b-2 review 1, L1). Nothing is opened here: a name that is not a regular file — a
 * folder, a FIFO, a device — is refused on its `stat`, before any open could block on it
 * (L7), and one this process may not read is missing to the page as it is to the route.
 */
const locate = (
  findingId: string,
  stored: StoredProofs,
  name: string,
):
  | { readonly _tag: "file"; readonly real: string; readonly size: number }
  | ({ readonly _tag: "refused" } & ProofReadRefusal) => {
  if (!safeName(name) || !stored.files.includes(name))
    return {
      _tag: "refused",
      reason: "not_a_proof",
      detail: `'${name}' is not one of ${findingId}'s proof files.`,
    };
  if (!ownProofsFolder(stored.folder))
    return {
      _tag: "refused",
      reason: "missing",
      detail: `${findingId}'s proofs folder is not on disk at ${stored.folder}, or is not a folder of its own.`,
    };
  let real: string;
  let realFolder: string;
  try {
    realFolder = realpathSync(stored.folder);
    real = realpathSync(join(stored.folder, name));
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
  try {
    const stat = statSync(real);
    if (!stat.isFile())
      return {
        _tag: "refused",
        reason: "missing",
        detail: `${name} is not a file in ${findingId}'s proofs folder.`,
      };
    accessSync(real, constants.R_OK);
    return { _tag: "file", real, size: stat.size };
  } catch {
    return unreadable(findingId, name);
  }
};

/** A listed file that is there and cannot be opened or read: missing, to the page. */
const unreadable = (
  findingId: string,
  name: string,
): { readonly _tag: "refused" } & ProofReadRefusal => ({
  _tag: "refused",
  reason: "missing",
  detail: `${name} cannot be read in ${findingId}'s proofs folder.`,
});

/**
 * The one HTTP exchange a proof file holds, for its row (round findpage): read from the same
 * bytes the page opens and by the same parser, so the row never says what the file does not.
 * A file longer than what is read says nothing: a second exchange may stand past the cut.
 */
const exchangeOf = (
  name: string,
  real: string,
  size: number,
): FindingProofFileView["exchange"] => {
  const read = readLocatedProof("", name, real, size);
  if (read._tag === "refused" || read.view.truncated) return null;
  const capture = parseHttpCapture(read.view.content);
  return capture === undefined
    ? null
    : { method: capture.method, path: capture.path, status: capture.status };
};

/** A finding's proofs as they stand on disk now: the page's Proofs block. */
export const proofsOnDisk = (stored: StoredProofs): FindingProofsView => {
  const there = ownProofsFolder(stored.folder);
  const state =
    stored.copiedAt === null ? "not_copied" : there ? "copied" : "missing";
  return {
    folder: stored.folder,
    state,
    files: stored.files.map((name) => {
      const found = there ? locate("", stored, name) : undefined;
      const size = found?._tag === "file" ? found.size : null;
      return {
        name,
        size,
        present: size !== null,
        requestId: proofRequestOf(name, stored.cited),
        exchange:
          found?._tag === "file"
            ? exchangeOf(name, found.real, found.size)
            : null,
      };
    }),
  };
};

/**
 * Where a cut of `length` bytes ends without splitting a UTF-8 character (F6b-2 review 1,
 * n6): at `length`, or up to three bytes before it when the last character's bytes run
 * past the cut. Bytes that are no UTF-8 at all are left where they are.
 */
const characterBoundary = (buffer: Buffer, length: number): number => {
  for (let back = 1; back <= 4 && back <= length; back += 1) {
    const byte = buffer[length - back] ?? 0;
    // A continuation byte: the character began earlier.
    if ((byte & 0xc0) === 0x80) continue;
    const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return needs > back ? length - back : length;
  }
  return length;
};

/**
 * One proof file of a finding, read by the rule in this module's header. Answers its
 * content, or why it is refused. A file that cannot be opened or read after it was found
 * — its mode changed, it was removed between the check and the open — is missing, never a
 * failure of the request (F6b-2 review 1, L1).
 */
export const readProofFile = (
  findingId: string,
  stored: StoredProofs,
  name: string,
):
  | { readonly _tag: "read"; readonly view: FindingProofContentView }
  | ({ readonly _tag: "refused" } & ProofReadRefusal) => {
  const found = locate(findingId, stored, name);
  if (found._tag === "refused") return found;
  return readLocatedProof(findingId, name, found.real, found.size);
};

/**
 * Reads a proof file {@link locate} found: the half of {@link readProofFile} that opens it.
 * Its own function so the rule it holds can be tested without a race (F6b-2 review 2, L2 a):
 * a file that was there at the check and cannot be opened now is answered *missing*.
 */
export const readLocatedProof = (
  findingId: string,
  name: string,
  real: string,
  size: number,
):
  | { readonly _tag: "read"; readonly view: FindingProofContentView }
  | ({ readonly _tag: "refused" } & ProofReadRefusal) => {
  const length = Math.min(size, FINDING_PROOF_READ_MAX_BYTES);
  const buffer = Buffer.alloc(length);
  let read = 0;
  try {
    // Never blocking: what was a regular file a moment ago is opened as one, whatever
    // it has been swapped for since.
    const handle = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      while (read < length) {
        const got = readSync(handle, buffer, read, length - read, read);
        if (got === 0) break;
        read += got;
      }
    } finally {
      closeSync(handle);
    }
  } catch {
    return unreadable(findingId, name);
  }
  const truncated = size > read;
  const shown = truncated ? characterBoundary(buffer, read) : read;
  return {
    _tag: "read",
    view: {
      name,
      size,
      content: buffer.subarray(0, shown).toString("utf8"),
      shownBytes: shown,
      truncated,
    },
  };
};
