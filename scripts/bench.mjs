// Measures recorder hook latency on a real project:
//   node scripts/bench.mjs <projectRoot> [runs]
// Uses a throwaway store; never touches the project's .git.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2] ?? process.cwd());
const runs = Number(process.argv[3] ?? 20);
const recorder = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../plugin/dist/recorder.cjs',
);

function hook(home, payload) {
  const t = performance.now();
  const r = spawnSync(process.execPath, [recorder], {
    input: JSON.stringify(payload),
    env: { ...process.env, CHANGETRAIL_HOME: home, CLAUDE_PROJECT_DIR: root },
  });
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return performance.now() - t;
}

const pct = (xs, p) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const fmt = (xs) =>
  `p50 ${pct(xs, 50).toFixed(0)} ms · p95 ${pct(xs, 95).toFixed(0)} ms · max ${Math.max(...xs).toFixed(0)} ms`;

function bench(label, fsmonitor) {
  const home = mkdtempSync(path.join(tmpdir(), 'changetrail-bench-'));
  try {
    const base = { session_id: 'bench', cwd: root, prompt_id: 'p' };
    hook(home, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'bench' });
    if (fsmonitor) {
      const ws = spawnSync('find', [home, '-name', 'shadow.git', '-maxdepth', '3'], {
        encoding: 'utf8',
      }).stdout.trim();
      spawnSync('git', ['--git-dir', ws, 'config', 'core.fsmonitor', 'true']);
    }
    const bash = (i) => ({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `t${i}`,
      tool_input: { command: 'npm run build' },
    });
    const cold = hook(home, bash('cold'));
    const warm = [];
    for (let i = 0; i < runs; i++) warm.push(hook(home, bash(i)));
    const edit = [];
    for (let i = 0; i < runs; i++) {
      edit.push(
        hook(home, {
          ...base,
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_use_id: `e${i}`,
          tool_input: { file_path: path.join(root, 'package.json') },
        }),
      );
    }
    const noop = [];
    for (let i = 0; i < runs; i++)
      noop.push(
        hook(home, {
          ...base,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_use_id: `r${i}`,
          tool_input: { command: 'git status' },
        }),
      );
    console.log(`\n${label}`);
    console.log(`  Bash snapshot, cold         ${cold.toFixed(0)} ms`);
    console.log(`  Bash snapshot, warm         ${fmt(warm)}`);
    console.log(`  Edit pre-hook               ${fmt(edit)}`);
    console.log(`  Read-only Bash (fast path)  ${fmt(noop)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const count = spawnSync('git', ['ls-files', '-co', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 1 << 28,
}).stdout.split('\n').length;
console.log(`Project: ${root} (${count} files not ignored), ${runs} runs`);
bench('fsmonitor off', false);
if (process.platform === 'darwin' || process.platform === 'win32') bench('fsmonitor on', true);
