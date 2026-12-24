import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const DEFAULT_ATOMIC_FILE_MODE = 0o600;
export const DEFAULT_ATOMIC_DIR_MODE = 0o700;
export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

function isErrnoCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Best effort: Windows filesystems may not support POSIX mode bits.
  }
}

function tryUnlink(targetPath: string): void {
  try {
    unlinkSync(targetPath);
  } catch (error) {
    if (!isErrnoCode(error, ["ENOENT"])) {
      throw error;
    }
  }
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error("Short write while persisting atomic file.");
    }
    offset += written;
  }
}

export function ensurePrivateDir(dirPath: string, mode = DEFAULT_ATOMIC_DIR_MODE): void {
  mkdirSync(dirPath, { recursive: true, mode });
  tryChmod(dirPath, mode);
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  mode = DEFAULT_ATOMIC_FILE_MODE,
): void {
  const dir = dirname(filePath);
  ensurePrivateDir(dir, DEFAULT_ATOMIC_DIR_MODE);

  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
  const nonce = randomBytes(8).toString("hex");
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${nonce}.tmp`);

  let fd: number | undefined;
  let movedIntoPlace = false;
  try {
    const openFlags =
      fsConstants.O_WRONLY
      | fsConstants.O_CREAT
      | fsConstants.O_EXCL
      | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, openFlags, mode);
    writeAllSync(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    tryChmod(tmpPath, mode);

    try {
      renameSync(tmpPath, filePath);
      movedIntoPlace = true;
    } catch (renameError) {
      if (process.platform !== "win32" || !isErrnoCode(renameError, ["EEXIST", "EPERM", "EACCES"])) {
        throw renameError;
      }
      // On Windows, replacing an existing destination can fail with EEXIST/EPERM.
      // Swap via a sibling backup so the original file is preserved if replacement fails.
      const backupPath = join(dir, `.${basename(filePath)}.${process.pid}.${nonce}.bak`);
      let backedUp = false;
      try {
        try {
          renameSync(filePath, backupPath);
          backedUp = true;
        } catch (backupError) {
          if (!isErrnoCode(backupError, ["ENOENT"])) {
            tryUnlink(filePath);
          }
        }
        renameSync(tmpPath, filePath);
        movedIntoPlace = true;
        if (backedUp) {
          tryUnlink(backupPath);
        }
      } catch (fallbackError) {
        if (backedUp) {
          try {
            renameSync(backupPath, filePath);
          } catch {
            // Preserve the replacement error as the primary failure.
          }
        }
        throw fallbackError;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during unwind.
      }
    }
    if (!movedIntoPlace) {
      try {
        tryUnlink(tmpPath);
      } catch {
        // Ignore temp cleanup error during unwind.
      }
    }
  }
}

export function readFileSafeBounded(
  filePath: string,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Buffer | undefined {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive integer.");
  }

  let lstat;
  try {
    lstat = lstatSync(filePath);
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT"])) {
      return undefined;
    }
    throw error;
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink at "${filePath}".`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Refusing to read non-regular file at "${filePath}".`);
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT"])) {
      return undefined;
    }
    throw error;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular file at "${filePath}".`);
    }
    if (stat.size > maxBytes) {
      throw new RangeError(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes.`);
    }

    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    let total = 0;
    while (true) {
      const read = readSync(fd, scratch, 0, scratch.byteLength, null);
      if (read <= 0) {
        break;
      }
      total += read;
      if (total > maxBytes) {
        throw new RangeError(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function readJsonSafe(
  filePath: string,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): unknown {
  const raw = readFileSafeBounded(filePath, maxBytes);
  if (raw === undefined) {
    return undefined;
  }
  const text = raw.toString("utf8");
  return JSON.parse(text) as unknown;
}
