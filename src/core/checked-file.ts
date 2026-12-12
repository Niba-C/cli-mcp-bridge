import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute } from "node:path";

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
  return actual.isFile() && actual.nlink === 1n && identity(expected) === identity(actual) &&
    expected.size === actual.size && expected.mtimeNs === actual.mtimeNs && expected.ctimeNs === actual.ctimeNs;
}

/** The canonical directory path, its directory entry and its opened descriptor must agree. */
export function checkedDirectoryIdentity(path: string): string {
  if (!isAbsolute(path) || realpathSync.native(path) !== path) throw new Error("Indirect directory path");
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory()) throw new Error("Not a directory");
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (!opened.isDirectory() || !current.isDirectory() || identity(entry) !== identity(opened) ||
        identity(current) !== identity(opened) || realpathSync.native(path) !== path) {
      throw new Error("Directory identity changed");
    }
    return identity(opened);
  } finally {
    closeSync(fd);
  }
}

/** Check ownership and bind the canonical entry to its filesystem creation identity. */
export function checkedOwnedDirectoryIdentity(path: string): string {
  const checked = checkedDirectoryIdentity(path);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || checked !== identity(stat) || stat.uid !== BigInt(process.getuid?.() ?? -1)) {
    throw new Error("Directory identity or owner changed");
  }
  return [checked, stat.birthtimeNs].join(":");
}

/** Use a bounded regular file descriptor and check its path identity before and after. */
export function withCheckedFile<T>(
  path: string,
  maxBytes: number,
  read: (fd: number, stat: BigIntStats, parentIdentity: string) => T,
): T | null {
  const parent = dirname(path);
  const parentIdentity = checkedDirectoryIdentity(parent);
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (entry === undefined) {
    if (checkedDirectoryIdentity(parent) !== parentIdentity) throw new Error("Parent changed while checking the file");
    return null;
  }
  if (!entry.isFile() || entry.nlink !== 1n || realpathSync.native(path) !== path) throw new Error("Indirect or non-regular file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFile(entry, opened) || checkedDirectoryIdentity(parent) !== parentIdentity) {
      throw new Error("File or parent changed before reading");
    }
    if (opened.size > maxBytes) throw new Error("File exceeds byte limit");
    const result = read(fd, opened, parentIdentity);
    if (!sameFile(opened, fstatSync(fd, { bigint: true })) ||
        !sameFile(opened, lstatSync(path, { bigint: true })) ||
        checkedDirectoryIdentity(parent) !== parentIdentity || realpathSync.native(path) !== path) {
      throw new Error("File or parent changed while reading");
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

/** Read at most the given byte limit from a regular file whose parents and entry are unchanged. */
export function readCheckedFile(path: string, maxBytes: number): {
  readonly bytes: Buffer;
  readonly stat: BigIntStats;
  readonly parentIdentity: string;
} | null {
  return withCheckedFile(path, maxBytes, (fd, stat, parentIdentity) => {
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("File was truncated while reading");
      offset += count;
    }
    return { bytes, stat, parentIdentity };
  });
}

/** Copy in bounded chunks to a newly created regular file. */
export function copyCheckedFile(source: string, target: string, maxBytes: number, targetParentIdentity: string): number {
  const size = withCheckedFile(source, maxBytes, (input, stat) => {
    const targetParent = dirname(target);
    if (checkedDirectoryIdentity(targetParent) !== targetParentIdentity) throw new Error("Copy parent changed");
    const output = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      Number(stat.mode & 0o777n));
    try {
      const opened = fstatSync(output, { bigint: true });
      if (!sameFile(opened, lstatSync(target, { bigint: true })) ||
          checkedDirectoryIdentity(targetParent) !== targetParentIdentity || realpathSync.native(target) !== target) {
        throw new Error("Copy target changed before writing");
      }
      const size = Number(stat.size);
      const chunk = Buffer.alloc(Math.min(64 * 1024, size));
      let offset = 0;
      while (offset < size) {
        const count = readSync(input, chunk, 0, Math.min(chunk.length, size - offset), offset);
        if (count === 0) throw new Error("Source was truncated while copying");
        let written = 0;
        while (written < count) {
          const countWritten = writeSync(output, chunk, written, count - written, offset + written);
          if (countWritten === 0) throw new Error("Incomplete file copy");
          written += countWritten;
        }
        offset += count;
      }
      const finished = fstatSync(output, { bigint: true });
      if (finished.size !== stat.size || !sameFile(finished, lstatSync(target, { bigint: true })) ||
          checkedDirectoryIdentity(targetParent) !== targetParentIdentity || realpathSync.native(target) !== target) {
        throw new Error("Copy target changed while writing");
      }
      return size;
    } finally {
      closeSync(output);
    }
  });
  if (size === null) throw new Error("Source file disappeared");
  return size;
}
