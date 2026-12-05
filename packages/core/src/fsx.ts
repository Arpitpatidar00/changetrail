import {
  appendFileSync,
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

let tmpCounter = 0;

/** Writes via tmp file + rename so readers never see a partial file. */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpCounter++}.tmp`;
  const fd = openSync(tmp, 'w', FILE_MODE);
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value)}\n`);
}

/** Returns `undefined` for a missing or unparsable file. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/**
 * Appends one line. If a crash left the file without a trailing newline, the
 * torn fragment is terminated first so it cannot swallow this record.
 */
export function appendLine(file: string, line: string): void {
  ensureDir(path.dirname(file));
  const prefix = endsWithNewline(file) ? '' : '\n';
  appendFileSync(file, `${prefix}${line}\n`, { mode: FILE_MODE });
}

function endsWithNewline(file: string): boolean {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    if (size === 0) return true;
    fd = openSync(file, 'r');
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] === 10;
  } catch {
    return true; // Missing file.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function fileSize(file: string): number | undefined {
  try {
    return statSync(file).size;
  } catch {
    return undefined;
  }
}

/** Appends to a log file and rotates it to `<file>.1` past `maxBytes`. */
export function appendRotating(file: string, line: string, maxBytes = 1024 * 1024): void {
  try {
    if ((fileSize(file) ?? 0) > maxBytes) renameSync(file, `${file}.1`);
    appendLine(file, line);
    chmodSync(file, FILE_MODE);
  } catch {
    // Logging must never throw.
  }
}
