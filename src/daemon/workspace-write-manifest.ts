import { createHash } from "node:crypto";
import { lstatSync, opendirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ZBridgeError } from "../contracts/errors.ts";
import { payloadHash } from "../contracts/json.ts";
import { assertRelativeTargetPath } from "../contracts/operation.ts";
import { checkedDirectoryIdentity, withCheckedFile } from "../core/checked-file.ts";
import type {
  VerifiedFileChange, WorkspaceDirectoryState, WorkspaceFileState, WorkspaceWriteEvidence, WorkspaceWriteFile,
  WorkspaceWriteManifest,
} from "../storage/repositories/workspace-write.ts";
import { isWorkspaceCopySkippedDirectory, isWorkspaceCopySkippedFile } from "./workspacemgr.ts";

const MAX_FILES = 10_000;
const MAX_DIRECTORIES = 10_000;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_SCAN_ENTRIES = 30_000;

export function canonicalCopyRoot(path: string): string {
  if (!lstatSync(path).isDirectory()) throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "工作副本根不是普通目录");
  return realpathSync.native(path);
}

function ordered<T extends { readonly path: string }>(values: Iterable<T>): T[] {
  return [...values].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function manifestFromMaps(rootIdentity: string, files: ReadonlyMap<string, WorkspaceFileState>,
  directories: ReadonlyMap<string, string>): WorkspaceWriteManifest {
  return {
    version: 1,
    rootIdentity,
    directories: ordered([...directories].map(([path, identity]) => ({ path, identity }))),
    files: ordered([...files].map(([path, state]) => ({ path, ...state }))),
  };
}

function directoryClock(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Complete, bounded copy manifest. Any anomalous entry invalidates the scan. */
export function scanWorkspaceManifest(root: string, kind: "copy" | "source" = "copy"): WorkspaceWriteManifest {
  const rootIdentity = checkedDirectoryIdentity(root);
  const files = new Map<string, WorkspaceFileState>();
  const directories = new Map<string, string>();
  let totalBytes = 0;
  let entriesSeen = 0;
  const chunk = Buffer.alloc(64 * 1024);
  const visit = (relative: string, expectedIdentity: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error("Workspace manifest depth limit");
    const dir = join(root, relative);
    const clock = directoryClock(dir);
    if (checkedDirectoryIdentity(dir) !== expectedIdentity) throw new Error("Workspace directory changed");
    const listing = opendirSync(dir);
    try {
      for (let entry = listing.readSync(); entry !== null; entry = listing.readSync()) {
        if (++entriesSeen > MAX_SCAN_ENTRIES) throw new Error("Workspace manifest entry limit");
        const path = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
        const full = join(root, path);
        const protectedEntry = entry.isDirectory() ? isWorkspaceCopySkippedDirectory(entry.name) : isWorkspaceCopySkippedFile(entry.name);
        if (kind === "source" && (protectedEntry ||
            (!entry.isDirectory() && (!entry.isFile() || lstatSync(full).nlink !== 1)))) continue;
        if (protectedEntry) throw new Error("Protected entry in working copy");
        assertRelativeTargetPath(path);
        if (entry.isDirectory()) {
          if (directories.size >= MAX_DIRECTORIES) throw new Error("Workspace manifest directory limit");
          const identity = checkedDirectoryIdentity(full);
          directories.set(path, identity);
          visit(path, identity, depth + 1);
          continue;
        }
        if (!entry.isFile()) throw new Error("Workspace entry is not a regular file");
        if (files.size >= MAX_FILES) throw new Error("Workspace manifest file limit");
        const file = withCheckedFile(full, MAX_BYTES - totalBytes, (fd, stat, parentIdentity) => {
          if (parentIdentity !== expectedIdentity) throw new Error("Workspace file parent changed");
          const size = Number(stat.size);
          const hash = createHash("sha256");
          let offset = 0;
          while (offset < size) {
            const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
            if (count === 0) throw new Error("Workspace file truncated while scanning");
            hash.update(chunk.subarray(0, count));
            offset += count;
          }
          return { size, sha256: "sha256:" + hash.digest("hex"), identity: `${stat.dev}:${stat.ino}:${stat.ctimeNs}` };
        });
        if (file === null) throw new Error("Workspace file disappeared");
        totalBytes += file.size;
        files.set(path, { sha256: file.sha256, identity: file.identity });
      }
    } finally {
      listing.closeSync();
    }
    if (checkedDirectoryIdentity(dir) !== expectedIdentity || directoryClock(dir) !== clock) {
      throw new Error("Workspace directory changed while scanning");
    }
  };
  visit("", rootIdentity, 0);
  return manifestFromMaps(rootIdentity, files, directories);
}

export function manifestEquals(a: WorkspaceWriteManifest, b: WorkspaceWriteManifest): boolean {
  return payloadHash(a) === payloadHash(b);
}

export function manifestChanges(before: WorkspaceWriteManifest, after: WorkspaceWriteManifest): readonly VerifiedFileChange[] {
  const previous = new Map(before.files.map((file) => [file.path, file.sha256]));
  const current = new Map(after.files.map((file) => [file.path, file.sha256]));
  const paths = new Set([...previous.keys(), ...current.keys()]);
  const changes: VerifiedFileChange[] = [];
  for (const path of paths) {
    const oldHash = previous.get(path) ?? null;
    const newHash = current.get(path) ?? null;
    if (oldHash !== newHash) changes.push({ path, before: oldHash, after: newHash });
  }
  return ordered(changes);
}

export function contentMirror(a: WorkspaceWriteManifest, b: WorkspaceWriteManifest): boolean {
  return manifestChanges(a, b).length === 0 &&
    payloadHash(a.directories.map(({ path }) => path)) === payloadHash(b.directories.map(({ path }) => path));
}

export function sameChanges(left: readonly VerifiedFileChange[], right: readonly VerifiedFileChange[]): boolean {
  return payloadHash(ordered(left)) === payloadHash(ordered(right));
}

function ancestors(files: readonly WorkspaceWriteFile[]): Set<string> {
  const added = new Set<string>();
  for (const file of files) {
    if (file.before !== null || file.observed === null || file.written !== true) continue;
    const parts = file.path.split("/");
    parts.pop();
    while (parts.length > 0) {
      added.add(parts.join("/"));
      parts.pop();
    }
  }
  return added;
}

/** Apply an accepted call to an expected manifest, checking every old and new state. */
export function replayWrite(before: WorkspaceWriteManifest, evidence: Pick<WorkspaceWriteEvidence, "files" | "directoriesAdded">):
  WorkspaceWriteManifest | null {
  const files = new Map<string, WorkspaceFileState>(before.files.map(({ path, sha256, identity }) => [path, { sha256, identity }]));
  const directories = new Map(before.directories.map(({ path, identity }) => [path, identity]));
  if (evidence.files.length === 0) return null;
  const seen = new Set<string>();
  for (const file of evidence.files) {
    const old = files.get(file.path) ?? null;
    if (seen.has(file.path) || file.written === null || (old?.sha256 ?? null) !== file.before ||
      (old?.identity ?? null) !== file.beforeIdentity ||
      (file.observed?.sha256 ?? null) !== (file.written ? file.after : file.before)) return null;
    seen.add(file.path);
    if (!file.written && (file.observed?.identity ?? null) !== file.beforeIdentity) return null;
    if (file.observed === null) files.delete(file.path);
    else files.set(file.path, file.observed);
  }
  const permitted = ancestors(evidence.files);
  for (const dir of evidence.directoriesAdded) {
    if (!permitted.has(dir.path) || directories.has(dir.path) || files.has(dir.path)) return null;
    directories.set(dir.path, dir.identity);
  }
  return manifestFromMaps(before.rootIdentity, files, directories);
}

export function observedWrite(
  before: WorkspaceWriteManifest, after: WorkspaceWriteManifest, pending: WorkspaceWriteEvidence,
  written: ReadonlySet<string>,
): { readonly files: readonly (WorkspaceWriteFile & { readonly written: boolean })[];
  readonly directoriesAdded: readonly WorkspaceDirectoryState[] } | null {
  const observed = new Map(after.files.map(({ path, sha256, identity }) => [path, { sha256, identity }]));
  const baselineDirectories = new Set(before.directories.map(({ path }) => path));
  const files = pending.files.map((file) => ({
    ...file,
    observed: observed.get(file.path) ?? null,
    written: written.has(file.path),
  }));
  const directoriesAdded = after.directories.filter(({ path }) => !baselineDirectories.has(path));
  const replayed = replayWrite(before, { files, directoriesAdded });
  return replayed !== null && manifestEquals(replayed, after) ? { files, directoriesAdded } : null;
}
