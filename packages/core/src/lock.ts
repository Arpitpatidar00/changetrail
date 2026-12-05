import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface LockOptions {
  /** A lock older than this is considered abandoned (crashed holder). */
  staleMs?: number;
  /** Give up after waiting this long. */
  timeoutMs?: number;
}

export class LockTimeoutError extends Error {
  constructor(dir: string) {
    super(`Timed out waiting for lock ${dir}`);
    this.name = 'LockTimeoutError';
  }
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/**
 * `mkdir`-based mutual exclusion across processes. `mkdir` is atomic on every
 * filesystem we care about, needs no native module, and survives `kill -9`
 * through the stale timeout.
 */
export function acquireLock(lockDir: string, opts: LockOptions = {}): () => void {
  const staleMs = opts.staleMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const start = Date.now();
  let delay = 5;
  mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      try {
        writeFileSync(path.join(lockDir, 'owner'), `${process.pid}\n`);
      } catch {
        // Owner info is advisory.
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(lockDir, { recursive: true, force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    try {
      if (Date.now() - statSync(lockDir).mtimeMs > staleMs) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // Released between our mkdir and stat.
    }
    if (Date.now() - start > timeoutMs) throw new LockTimeoutError(lockDir);
    sleepSync(delay);
    delay = Math.min(delay * 2, 100);
  }
}

export function withLock<T>(lockDir: string, fn: () => T, opts?: LockOptions): T {
  const release = acquireLock(lockDir, opts);
  try {
    return fn();
  } finally {
    release();
  }
}
