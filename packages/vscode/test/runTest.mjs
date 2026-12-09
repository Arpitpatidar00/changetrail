// Integration tests in a real VS Code: records a chat with the real recorder
// into a temp project, then drives the extension against it.
//   node packages/vscode/test/runTest.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDevelopmentPath = path.resolve(here, '..');
const recorder = path.resolve(here, '../../../plugin/dist/recorder.cjs');
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'changetrail-it-root-')));
const home = mkdtempSync(path.join(tmpdir(), 'changetrail-it-home-'));
const userData = mkdtempSync(path.join(tmpdir(), 'changetrail-it-user-'));
const env = { ...process.env, CHANGETRAIL_HOME: home, CLAUDE_PROJECT_DIR: root };
const demo = process.env.CHANGETRAIL_SUITE?.includes('demo');
spawnSync('mkdir', ['-p', path.join(userData, 'User')]);
writeFileSync(
  path.join(userData, 'User', 'settings.json'),
  JSON.stringify({
    // As after accepting the one-time "Review chat changes inline?" prompt.
    'diffEditor.renderSideBySide': false,
    'diffEditor.codeLens': true,
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    ...(demo
      ? {
          'window.newWindowDimensions': 'maximized',
          'workbench.secondarySideBar.defaultVisibility': 'hidden',
          'chat.disableAIFeatures': true,
          'editor.minimap.enabled': false,
          'window.zoomLevel': Number(process.env.DEMO_ZOOM ?? 0),
          'window.title': '${activeEditorShort}${separator}shop-app',
          'typescript.validate.enable': false,
          'javascript.validate.enable': false,
          'workbench.activityBar.location': 'default',
          ...(process.env.DEMO_THEME ? { 'workbench.colorTheme': process.env.DEMO_THEME } : {}),
        }
      : {}),
  }),
);
for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    cwd: root,
    env: {
      ...env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
};
const file = (rel, content) => writeFileSync(path.join(root, rel), content);
let n = 0;
let sessionId = 'it-session-1';
const hook = (event, fields = {}) => {
  const r = spawnSync(process.execPath, [recorder], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: root,
      prompt_id: 'p1',
      hook_event_name: event,
      ...fields,
    }),
    env,
  });
  if (r.status !== 0 || r.stdout.length)
    throw new Error(`hook ${event} misbehaved: ${r.status} ${r.stdout}`);
};
const tool = (name, rel, effect) => {
  const id = `toolu_${++n}`;
  const input = { file_path: path.join(root, rel) };
  hook('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id });
  effect();
  hook('PostToolUse', { tool_name: name, tool_input: input, tool_use_id: id, tool_response: {} });
};
const bash = (command, effect) => {
  const id = `toolu_${++n}`;
  hook('PreToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: id });
  effect();
  hook('PostToolUse', {
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: id,
    tool_response: {},
  });
};

// Project with committed files and one unrelated dirty file.
const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join('');
file('a.txt', lines);
file('gone.txt', 'delete me\n');
file(
  'w.txt',
  Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\nnine\r\nten\r\n'),
  ]),
);
sh('git', ['init', '-q']);
sh('git', ['add', '-A']);
sh('git', ['commit', '-qm', 'init']);
file('unrelated.txt', 'not from the chat\n');

// The recorded chat.
hook('SessionStart', { source: 'startup' });
hook('UserPromptSubmit', { prompt: 'Improve a.txt and tidy up' });
tool('Edit', 'a.txt', () =>
  file('a.txt', lines.replace('line 2\n', 'LINE TWO\n').replace('line 25\n', 'LINE 25\nextra\n')),
);
tool('Write', 'new.txt', () => file('new.txt', 'brand new\n'));
bash('rm gone.txt', () => unlinkSync(path.join(root, 'gone.txt')));
tool('Edit', 'w.txt', () =>
  file(
    'w.txt',
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        'ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\nNINE\r\nten\r\n',
      ),
    ]),
  ),
);
hook('Stop', {
  last_assistant_message: 'Updated a.txt, created new.txt, removed gone.txt, edited w.txt.',
});

if (process.env.CHANGETRAIL_SUITE?.includes('demo')) {
  // The demo is its own, newest chat: only its files show.
  sessionId = 'demo-session';
  hook('SessionStart', { source: 'startup' });
  const mk = (rel, t) => {
    spawnSync('mkdir', ['-p', path.dirname(path.join(root, rel))]);
    file(rel, t);
  };
  const cart = `export interface Item {
  id: string;
  price: number;
  qty: number;
}

export function subtotal(items: Item[]): number {
  let total = 0;
  for (const i of items) total += i.price * i.qty;
  return total;
}

export function applyDiscount(total: number, pct: number): number {
  return total - total * pct / 100;
}

export function formatPrice(n: number): string {
  return '$' + n.toFixed(2);
}
`;
  mk('src/cart.ts', cart);
  mk('src/util.ts', 'export const clamp=(n:number,a:number,b:number)=>Math.min(b,Math.max(a,n))\n');
  const cartTest = `import { applyDiscount, subtotal } from './cart';

test('subtotal adds up the items', () => {
  expect(subtotal([{ id: 'a', price: 250, qty: 2 }])).toBe(500);
});

test('discount rounds to whole cents', () => {
  expect(applyDiscount(999, 15)).toBe(849);
  expect(applyDiscount(1000, 150)).toBe(0);
});
`;
  mk('src/cart.test.ts', cartTest);
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'demo']);
  hook('UserPromptSubmit', {
    prompt: 'Use integer cents in the cart and clamp discounts',
    prompt_id: 'p2',
  });
  tool('Edit', 'src/cart.ts', () =>
    mk(
      'src/cart.ts',
      cart
        .replace('  price: number;', '  /** Price in integer cents. */\n  priceCents: number;')
        .replace(
          '  for (const i of items) total += i.price * i.qty;',
          '  for (const i of items) total += i.priceCents * i.qty;',
        )
        .replace(
          '  return total - total * pct / 100;',
          '  const p = clamp(pct, 0, 100);\n  return Math.round(total - (total * p) / 100);',
        )
        .replace("  return '$' + n.toFixed(2);", '  return `$${(n / 100).toFixed(2)}`;')
        .replace(
          'export interface Item',
          "import { clamp } from './util';\n\nexport interface Item",
        ),
    ),
  );
  tool('Edit', 'src/cart.test.ts', () =>
    mk(
      'src/cart.test.ts',
      cartTest
        .replace("test('discount rounds", "test.skip('discount rounds")
        .replace('  expect(applyDiscount(1000, 150)).toBe(0);\n', ''),
    ),
  );
  tool('Write', 'src/money.test.ts', () =>
    mk(
      'src/money.test.ts',
      "import { formatPrice } from './cart';\n\ntest('formats cents', () => {\n  expect(formatPrice(1999)).toBe('$19.99');\n});\n",
    ),
  );
  bash('npx prettier --write src', () =>
    mk(
      'src/util.ts',
      'export const clamp = (n: number, a: number, b: number) =>\n  Math.min(b, Math.max(a, n));\n',
    ),
  );
  hook('PostToolUse', {
    tool_name: 'TodoWrite',
    tool_use_id: 'toolu_todo',
    tool_input: {},
    prompt_id: 'p2',
    tool_response: {
      oldTodos: [],
      newTodos: [
        { content: 'Switch prices to integer cents', status: 'completed' },
        { content: 'Clamp discount percentage', status: 'completed' },
        { content: 'Run the test suite', status: 'in_progress' },
      ],
    },
  });
  hook('Stop', {
    prompt_id: 'p2',
    last_assistant_message:
      'Prices are now integer cents end to end. applyDiscount clamps the percentage to 0–100 and rounds to whole cents; formatPrice divides by 100. Added a test for formatPrice.',
  });
}

// An install from before the .cjs rename, under a "type": "module" package.json
// (as in a home folder): the extension must move it to a recorder that loads.
const claudeDir = mkdtempSync(path.join(tmpdir(), 'changetrail-it-claude-'));
writeFileSync(path.join(home, 'package.json'), '{"type":"module"}\n');
writeFileSync(path.join(home, 'recorder.js'), 'require("node:fs");\n');
writeFileSync(
  path.join(claudeDir, 'settings.json'),
  JSON.stringify({
    theme: 'dark',
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint.sh' }] }],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: process.execPath,
              args: [path.join(home, 'recorder.js')],
              timeout: 10,
            },
          ],
        },
      ],
    },
  }),
);

try {
  await runTests({
    // VSCODE_EXECUTABLE runs the suite in a fork (Antigravity, Cursor) instead of downloading VS Code.
    ...(process.env.VSCODE_EXECUTABLE
      ? { vscodeExecutablePath: process.env.VSCODE_EXECUTABLE }
      : {}),
    extensionDevelopmentPath,
    extensionTestsPath: path.join(here, process.env.CHANGETRAIL_SUITE ?? 'suite/index.cjs'),
    launchArgs: [
      root,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes',
      `--user-data-dir=${userData}`,
    ],
    extensionTestsEnv: {
      CHANGETRAIL_HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      CHANGETRAIL_IT_ROOT: root,
      DEMO_FILE: process.env.DEMO_FILE ?? '',
      DEMO_HOLD_MS: process.env.DEMO_HOLD_MS ?? '',
      DEMO_WALKTHROUGH: process.env.DEMO_WALKTHROUGH ?? '',
      DEMO_MARKERS: process.env.DEMO_MARKERS ?? '',
    },
  });
} catch (err) {
  console.error('Integration tests failed', err);
  process.exitCode = 1;
} finally {
  for (const d of [root, home, userData, claudeDir]) rmSync(d, { recursive: true, force: true });
}
