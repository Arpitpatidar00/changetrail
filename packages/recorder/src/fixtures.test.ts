/**
 * Replays the real hook payloads captured from Claude Code 2.1.308 (Phase 0)
 * against a temp copy of the sandbox repo, re-creating each tool's effect.
 */
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Harness } from './harness.js';
import { parseHookInput } from './payload.js';
import { handle } from './recorder.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../fixtures');

type Payload = Record<string, unknown> & {
  hook_event_name: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: Record<string, unknown>;
};

function load(version: string, event: string): Payload[] {
  try {
    return readFileSync(path.join(FIXTURES, version, `${event}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Payload);
  } catch {
    return [];
  }
}

const harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup();
});

const versions = readdirSync(FIXTURES).filter((d) => d.startsWith('claude-code-'));

describe.each(versions)('fixture replay %s', (version) => {
  it('records exactly the scripted chat', () => {
    const h = new Harness();
    harnesses.push(h);
    h.file('a.txt', 'line one\nline two\nline three\n');
    h.file('gone.txt', 'delete me\n');
    h.file('old.txt', 'move me\n');
    h.file('fmt.js', 'const x=1;const y = 2\n');
    h.sh('git', ['add', '-A']);
    h.sh('git', ['commit', '-qm', 'init']);

    const rewrite = (p: Payload): Payload =>
      JSON.parse(
        JSON.stringify(p).replaceAll('/SANDBOX', JSON.stringify(h.root).slice(1, -1)),
      ) as Payload;
    const deliver = (p: Payload) => {
      const input = parseHookInput(JSON.stringify(rewrite(p)));
      expect(input, `parse ${p.hook_event_name}`).toBeDefined();
      handle(input!, { env: h.env, spawnWarmup: () => undefined });
    };

    const posts = new Map<string, Payload>();
    for (const p of [...load(version, 'PostToolUse'), ...load(version, 'PostToolUseFailure')]) {
      posts.set(p.tool_use_id!, p);
    }
    const effect = (pre: Payload) => {
      const post = rewrite(posts.get(pre.tool_use_id!) ?? pre);
      const input = rewrite(pre).tool_input ?? {};
      const resp = post.tool_response ?? {};
      switch (pre.tool_name) {
        case 'Edit': {
          const fp = String(input.file_path);
          const cur = readFileSync(fp, 'utf8');
          h.file(
            path.relative(h.root, fp),
            cur.replace(String(input.old_string), String(input.new_string)),
          );
          break;
        }
        case 'Write':
          h.file(path.relative(h.root, String(input.file_path)), String(input.content));
          break;
        case 'NotebookEdit':
          h.file(path.relative(h.root, String(input.notebook_path)), String(resp.updated_file));
          break;
        case 'Bash': {
          const cmd = String(input.command);
          if (cmd.startsWith('rm ')) unlinkSync(h.file('gone.txt'));
          else if (cmd.startsWith('git mv')) h.sh('git', ['mv', 'old.txt', 'moved.txt']);
          else if (cmd.includes('prettier')) h.file('fmt.js', 'const x = 1;\nconst y = 2;\n');
          else if (cmd.includes('partial')) h.file('partial.txt', 'partial\n');
          break;
        }
      }
    };

    for (const p of load(version, 'SessionStart')) deliver(p);
    for (const p of load(version, 'UserPromptSubmit')) deliver(p);
    for (const pre of load(version, 'PreToolUse')) {
      deliver(pre);
      effect(pre);
      const post = posts.get(pre.tool_use_id!);
      if (post) deliver(post);
    }
    // TodoWrite has no Pre in the matcher; its Post is delivered on its own.
    for (const p of load(version, 'Stop')) deliver(p);
    for (const p of load(version, 'SessionEnd')) deliver(p);

    const sessionId = String(load(version, 'SessionStart')[0]!.session_id);
    h.sessionId = sessionId;
    const view = h.view();
    const files = h.files();
    expect(files.map((f) => `${f.status} ${f.entry.path}`).toSorted()).toEqual([
      'A nb.ipynb',
      'A new.txt',
      'A partial.txt',
      'D gone.txt',
      'M a.txt',
      'M fmt.js',
      'R moved.txt',
    ]);
    const a = files.find((f) => f.entry.path === 'a.txt')!;
    expect(a.entry.agentTypes).toEqual(['general-purpose']);
    expect(files.find((f) => f.entry.path === 'fmt.js')!.entry.formatterOnly).toBe(true);
    expect(files.find((f) => f.entry.path === 'partial.txt')!.entry.changes[0]!.flags?.failed).toBe(
      true,
    );
    expect(view.tasks.map((t) => t.status)).toEqual(['completed', 'completed']);
    expect(view.turns).toHaveLength(1);
    expect(view.turns[0]!.summary).toContain('All nine steps');
    expect(view.ended).toBe(true);
    expect(view.meta.title).toMatch(/^Do these steps exactly/);
  });
});
