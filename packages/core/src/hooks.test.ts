import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  hasRecorderHooks,
  mergeRecorderHooks,
  recorderHooks,
  removeRecorderHooks,
} from './hooks.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('recorder hooks', () => {
  it('plugin/hooks/hooks.json matches the shared spec', () => {
    const file = JSON.parse(readFileSync(path.join(repo, 'plugin/hooks/hooks.json'), 'utf8')) as {
      hooks: unknown;
    };
    expect(file.hooks).toEqual(recorderHooks('node', '${CLAUDE_PLUGIN_ROOT}/dist/recorder.js'));
  });

  it('merges idempotently and keeps other hooks', () => {
    const theirs = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint.sh' }] }],
    };
    const ours = recorderHooks('/usr/local/bin/node', '/Users/me/.chatdiff/recorder.js');
    const once = mergeRecorderHooks(theirs, ours);
    const twice = mergeRecorderHooks(once, ours);
    expect(twice).toEqual(once);
    expect(once.PreToolUse).toHaveLength(2);
    expect(hasRecorderHooks(once)).toBe(true);
    const removed = removeRecorderHooks(once);
    expect(removed).toEqual(theirs);
    expect(hasRecorderHooks(removed)).toBe(false);
  });
});
