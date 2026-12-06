import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  hasRecorderHooks,
  isOurPlugin,
  mergeRecorderHooks,
  RECORDER_FILE,
  recorderEntries,
  recorderHooks,
  removeRecorderHooks,
} from './hooks.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('recorder hooks', () => {
  it('plugin/hooks/hooks.json matches the shared spec', () => {
    const file = JSON.parse(readFileSync(path.join(repo, 'plugin/hooks/hooks.json'), 'utf8')) as {
      hooks: unknown;
    };
    expect(file.hooks).toEqual(
      recorderHooks('node', `${'${CLAUDE_PLUGIN_ROOT}'}/dist/${RECORDER_FILE}`),
    );
  });

  it('merges idempotently and keeps other hooks', () => {
    const theirs = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint.sh' }] }],
    };
    const ours = recorderHooks('/usr/local/bin/node', `/Users/me/.changetrail/${RECORDER_FILE}`);
    const once = mergeRecorderHooks(theirs, ours);
    const twice = mergeRecorderHooks(once, ours);
    expect(twice).toEqual(once);
    expect(once.PreToolUse).toHaveLength(2);
    expect(hasRecorderHooks(once)).toBe(true);
    const removed = removeRecorderHooks(once);
    expect(removed).toEqual(theirs);
    expect(hasRecorderHooks(removed)).toBe(false);
  });

  it('re-registering replaces entries for the older recorder.js', () => {
    const old = recorderHooks('/usr/bin/node', '/Users/me/.changetrail/recorder.js');
    expect(recorderEntries(old)).toEqual([
      { command: '/usr/bin/node', script: '/Users/me/.changetrail/recorder.js' },
    ]);
    const next = recorderHooks('/usr/bin/node', `/Users/me/.changetrail/${RECORDER_FILE}`);
    const merged = mergeRecorderHooks(old, next);
    expect(merged).toEqual(next);
    expect(recorderEntries(merged)).toEqual([
      { command: '/usr/bin/node', script: `/Users/me/.changetrail/${RECORDER_FILE}` },
    ]);
  });

  it('adopts hooks and plugins installed under the old ChatDiff name', () => {
    const old = recorderHooks('/usr/bin/node', '/Users/me/.chatdiff/recorder.cjs');
    expect(hasRecorderHooks(old)).toBe(true);
    const next = recorderHooks('/usr/bin/node', `/Users/me/.changetrail/${RECORDER_FILE}`);
    expect(mergeRecorderHooks(old, next)).toEqual(next);
    expect(isOurPlugin('chatdiff@chatdiff')).toBe(true);
    expect(isOurPlugin('changetrail@changetrail')).toBe(true);
    expect(isOurPlugin('other@market')).toBe(false);
  });
});
