import { migrateLegacyStore } from '@changetrail/core';
import { runCli } from './cli.js';

migrateLegacyStore(process.env);

runCli(process.argv.slice(2), {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  env: process.env,
  color: !!process.stdout.isTTY && !process.env.NO_COLOR,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`changetrail: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
