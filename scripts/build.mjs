// Bundles each package with esbuild. The recorder must be a single file with
// zero runtime dependencies (it runs once per hook event).
import { build } from 'esbuild';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const r = (...p) => path.join(root, ...p);
const watch = process.argv.includes('--watch');
const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  alias: { '@changetrail/core': r('packages/core/src/index.ts') },
};

const recorder = {
  ...common,
  entryPoints: [r('packages/recorder/src/main.ts')],
  outfile: r('plugin/dist/recorder.cjs'), // .cjs: see RECORDER_FILE in core/hooks.ts
  format: 'cjs',
  minify: true,
  banner: { js: '#!/usr/bin/env node' },
};
const cli = {
  ...common,
  entryPoints: [r('packages/cli/src/main.ts')],
  outfile: r('packages/cli/dist/changetrail.cjs'),
  format: 'cjs',
  banner: { js: '#!/usr/bin/env node' },
};
const vscode = {
  ...common,
  entryPoints: [r('packages/vscode/src/extension.ts')],
  outfile: r('packages/vscode/dist/extension.js'),
  format: 'cjs',
  external: ['vscode'],
  minify: !watch,
  sourcemap: watch,
};

if (watch) {
  const { context } = await import('esbuild');
  for (const cfg of [recorder, cli, vscode]) await (await context(cfg)).watch();
} else {
  const hasExtension = existsSync(vscode.entryPoints[0]);
  await Promise.all([build(recorder), build(cli), ...(hasExtension ? [build(vscode)] : [])]);
  chmodSync(recorder.outfile, 0o755);
  chmodSync(cli.outfile, 0o755);
  // The extension ships its own copy of the recorder for "Install recorder".
  mkdirSync(r('packages/vscode/dist'), { recursive: true });
  copyFileSync(recorder.outfile, r('packages/vscode/dist/recorder.cjs'));
}
