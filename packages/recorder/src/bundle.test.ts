// The shipped recorder is an esbuild CommonJS bundle. Node picks a file's
// module type from the nearest package.json, so this runs the real bundle
// below a `"type": "module"` one — the setup that silently broke every hook
// when the bundle was named recorder.js.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECORDER_FILE } from '@changetrail/core';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'changetrail-bundle-'));
const script = path.join(dir, 'dist', RECORDER_FILE);

beforeAll(async () => {
  writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  await build({
    entryPoints: [path.join(here, 'main.ts')],
    outfile: script,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { '@changetrail/core': path.join(here, '../../core/src/index.ts') },
  });
}, 30_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('bundled recorder', () => {
  it('loads under a "type": "module" package.json', () => {
    const r = spawnSync(process.execPath, [script, '--selftest'], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toBe('ok');
  });

  it('records a hook event there', () => {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'project');
    spawnSync('git', ['init', '-q', project]);
    const r = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'bundle-1',
        cwd: project,
        hook_event_name: 'SessionStart',
        source: 'startup',
      }),
      env: { ...process.env, CHANGETRAIL_HOME: home, CLAUDE_PROJECT_DIR: project },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    const [ws] = readdirSync(path.join(home, 'v1'));
    expect(existsSync(path.join(home, 'v1', ws!, 'sessions', 'bundle-1', 'meta.json'))).toBe(true);
  });
});
