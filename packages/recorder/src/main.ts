/**
 * ChangeTrail recorder: one short process per Claude Code hook event.
 *
 * Hard rules: always exit 0 (exit 2 would block Claude), print nothing except
 * the opt-in reject notes JSON, never write to the project's .git.
 */
import { spawn } from 'node:child_process';
import { appendRotating, migrateLegacyStore, storeHome } from '@changetrail/core';
import path from 'node:path';
import { parseHookInput } from './payload.js';
import { handle, warmup } from './recorder.js';

const STDIN_GUARD_MS = 5_000;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8')), STDIN_GUARD_MS);
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

function logFatal(err: unknown): void {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  appendRotating(path.join(storeHome(), 'errors.log'), `${new Date().toISOString()} ${msg}`);
}

function spawnWarmup(root: string): void {
  const script = process.argv[1];
  if (!script) return;
  const child = spawn(process.execPath, [script, '--warmup', root], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.on('error', () => undefined);
  child.unref();
}

async function main(): Promise<void> {
  migrateLegacyStore(process.env);
  // Used by Doctor: proves the bundle loads and runs under this node.
  if (process.argv[2] === '--selftest') {
    process.stdout.write('ok\n');
    return;
  }
  if (process.argv[2] === '--warmup' && process.argv[3]) {
    warmup(process.argv[3], process.env);
    return;
  }
  const raw = await readStdin();
  const input = parseHookInput(raw);
  if (!input) return;
  const started = Date.now();
  const result = handle(input, { env: process.env, spawnWarmup });
  if (process.env.CHANGETRAIL_TIMING === '1') {
    appendRotating(
      path.join(storeHome(), 'timing.log'),
      `${new Date().toISOString()} ${input.event} ${input.toolName ?? ''} ${Date.now() - started}ms`,
    );
  }
  if (result.stdout) process.stdout.write(result.stdout);
}

main()
  .catch(logFatal)
  .finally(() => {
    process.exitCode = 0;
  });

process.on('uncaughtException', (err) => {
  logFatal(err);
  process.exit(0);
});
