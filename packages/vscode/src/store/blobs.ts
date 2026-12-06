import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cleanGitEnv, type Blob, type ShadowGit } from '@changetrail/core';

interface Request {
  sha: string;
  resolve: (b: Buffer | null) => void;
  reject: (e: Error) => void;
}

/**
 * Reads shadow-repo blobs through one long-lived `git cat-file --batch`
 * process (no per-blob spawn), with an LRU text cache.
 */
export class BlobService {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private queue: Request[] = [];
  private buf = Buffer.alloc(0);
  private readonly cache = new Map<string, string>();
  private cacheBytes = 0;
  private static readonly MAX_CACHE = 64 * 1024 * 1024;

  constructor(private readonly git: ShadowGit) {}

  private env(): NodeJS.ProcessEnv {
    return {
      ...cleanGitEnv(),
      GIT_DIR: this.git.gitDir,
      GIT_WORK_TREE: this.git.workTree,
      GIT_INDEX_FILE: this.git.indexFile,
    };
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.proc && this.proc.exitCode === null) return this.proc;
    const p = spawn('git', ['cat-file', '--batch'], { env: this.env(), cwd: this.git.workTree });
    p.stdout.on('data', (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.drain();
    });
    const fail = (e: Error) => {
      for (const r of this.queue.splice(0)) r.reject(e);
      this.proc = undefined;
      this.buf = Buffer.alloc(0);
    };
    p.on('error', fail);
    p.on('exit', () => fail(new Error('git cat-file exited')));
    p.stdin.on('error', () => undefined);
    this.proc = p;
    return p;
  }

  private drain(): void {
    for (;;) {
      const head = this.queue[0];
      if (!head) return;
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const header = this.buf.subarray(0, nl).toString('utf8');
      if (header.endsWith(' missing')) {
        this.buf = this.buf.subarray(nl + 1);
        this.queue.shift();
        head.resolve(null);
        continue;
      }
      const size = Number(header.split(' ')[2]);
      if (this.buf.length < nl + 1 + size + 1) return;
      const body = Buffer.from(this.buf.subarray(nl + 1, nl + 1 + size));
      this.buf = this.buf.subarray(nl + 1 + size + 1);
      this.queue.shift();
      head.resolve(body);
    }
  }

  bytes(sha: string): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      this.queue.push({ sha, resolve, reject });
      this.ensure().stdin.write(`${sha}\n`);
    });
  }

  /** UTF-8 text of a blob; `null` for an absent file. */
  async text(sha: Blob): Promise<string | null> {
    if (!sha) return null;
    const hit = this.cache.get(sha);
    if (hit !== undefined) {
      this.cache.delete(sha);
      this.cache.set(sha, hit);
      return hit;
    }
    const b = await this.bytes(sha);
    if (!b) return null;
    const t = b.toString('utf8');
    this.cache.set(sha, t);
    this.cacheBytes += t.length;
    while (this.cacheBytes > BlobService.MAX_CACHE && this.cache.size > 1) {
      const [k, v] = this.cache.entries().next().value as [string, string];
      this.cache.delete(k);
      this.cacheBytes -= v.length;
    }
    return t;
  }

  /** Stores text as a blob (`hash-object -w --stdin`). */
  hashText(text: string | Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn('git', ['hash-object', '-w', '--no-filters', '--stdin'], {
        env: this.env(),
        cwd: this.git.workTree,
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d: Buffer) => (out += d.toString()));
      p.stderr.on('data', (d: Buffer) => (err += d.toString()));
      p.on('error', reject);
      p.on('close', (code) =>
        code === 0 ? resolve(out.trim()) : reject(new Error(`hash-object failed: ${err}`)),
      );
      p.stdin.end(text);
    });
  }

  dispose(): void {
    this.proc?.kill();
    this.proc = undefined;
  }
}
